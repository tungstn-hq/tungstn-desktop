import { execFile } from "node:child_process";
import type { DesktopCapturerSource, Rectangle } from "electron";
import type { NativeScreenShareSource } from "./native-screen-share-sources";

const MAX_DESCENDANT_PIDS = 64;

export interface WindowsSource {
  name: string;
  source: Extract<NativeScreenShareSource, { kind: "windows_display" | "windows_window" }>;
  display_bounds?: Rectangle;
  descendant_pids?: number[];
}

export interface WindowsPreviewDisplay {
  id: string;
  label: string;
  isPrimary: boolean;
  bounds: Rectangle;
  scaleFactor: number;
  frequency: number | null;
}

export function matchWindowsPreviewDisplay(
  entry: WindowsSource,
  displays: readonly WindowsPreviewDisplay[],
): WindowsPreviewDisplay | undefined {
  if (entry.source.kind !== "windows_display") return undefined;
  const bounds = entry.display_bounds;
  if (!bounds) return undefined;
  const matches = displays.filter((display) => {
    // Display bounds enclose integer DIPs. Converting them back to physical pixels
    // can expand both edges by a DIP, including at 150% or 200% display scaling.
    const tolerance = Math.ceil(2 * display.scaleFactor);
    return Math.abs(display.bounds.x - bounds.x) <= tolerance && Math.abs(display.bounds.y - bounds.y) <= tolerance
      && Math.abs(display.bounds.width - bounds.width) <= tolerance && Math.abs(display.bounds.height - bounds.height) <= tolerance;
  });
  return matches.length === 1 ? matches[0] : undefined;
}

/** Previews decorate trusted inventory entries; they never create capture authority. */
export function matchWindowsSourcePreview(
  entry: WindowsSource,
  previews: readonly DesktopCapturerSource[],
  displays: readonly WindowsPreviewDisplay[],
): DesktopCapturerSource | undefined {
  const source = entry.source;
  if (source.kind === "windows_window") {
    return previews.find((preview) => /^window:([1-9]\d*):[01]$/.exec(preview.id)?.[1] === source.window);
  }
  const matchedDisplay = matchWindowsPreviewDisplay(entry, displays);
  if (!matchedDisplay) return undefined;
  return previews.find((preview) => preview.id.startsWith("screen:") && preview.display_id === matchedDisplay.id);
}

function parseDisplayBounds(value: unknown): Rectangle | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") throw new Error("Invalid native display bounds");
  const bounds = value as Record<string, unknown>;
  for (const key of ["x", "y", "width", "height"] as const) {
    const part = bounds[key];
    if (typeof part !== "number" || !Number.isInteger(part) || part > 0x7fff_ffff
      || part < (key === "x" || key === "y" ? -0x8000_0000 : 1)) {
      throw new Error("Invalid native display bounds");
    }
  }
  return { x: bounds.x as number, y: bounds.y as number, width: bounds.width as number, height: bounds.height as number };
}

function parseDescendantPids(value: unknown): number[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_DESCENDANT_PIDS) {
    throw new Error("Invalid native descendant PIDs");
  }
  const parsed: number[] = [];
  for (const pid of value) {
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 1 || pid > 0xffff_ffff) {
      throw new Error("Invalid native descendant PIDs");
    }
    parsed.push(pid);
  }
  return parsed.length > 0 ? parsed : undefined;
}

function decimal(value: unknown, maximum: bigint, nonzero = true): value is string {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,19})$/.test(value)) return false;
  const number = BigInt(value);
  return number <= maximum && (!nonzero || number > 0n);
}

/** Only the trusted helper's inventory is parsed here; renderer IDs never reach it. */
export function parseWindowsSources(json: string): WindowsSource[] {
  const input: unknown = JSON.parse(json);
  if (!Array.isArray(input) || input.length > 256) throw new Error("Invalid native source inventory");
  return input.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || !("name" in entry) || !("source" in entry)
      || typeof entry.name !== "string" || entry.name.length > 512) throw new Error("Invalid native source");
    const source = entry.source;
    if (!source || typeof source !== "object" || !("kind" in source)) throw new Error("Invalid native source identity");
    const identity = source as Record<string, unknown>;
    if (identity.kind === "windows_display" && decimal(identity.monitor, 0x7fff_ffff_ffff_ffffn)
      && decimal(identity.device_name_hash, 0xffff_ffff_ffff_ffffn, false)
      && Object.keys(identity).length === 3) {
      const displayBounds = parseDisplayBounds("display_bounds" in entry ? entry.display_bounds : undefined);
      const descendantPids = parseDescendantPids("descendant_pids" in entry ? entry.descendant_pids : undefined);
      if (descendantPids !== undefined) throw new Error("Invalid native descendant PIDs");
      return { name: entry.name, source: { kind: "windows_display", monitor: identity.monitor, device_name_hash: identity.device_name_hash },
        ...(displayBounds ? { display_bounds: displayBounds } : {}) };
    }
    if (identity.kind === "windows_window" && decimal(identity.window, 0x7fff_ffff_ffff_ffffn)
      && decimal(identity.process_started, 0xffff_ffff_ffff_ffffn) && typeof identity.owner_pid === "number"
      && Number.isInteger(identity.owner_pid) && identity.owner_pid > 0 && identity.owner_pid <= 0xffff_ffff
      && Object.keys(identity).length === 4) {
      const descendantPids = parseDescendantPids("descendant_pids" in entry ? entry.descendant_pids : undefined);
      return {
        name: entry.name,
        source: { kind: "windows_window", window: identity.window, owner_pid: identity.owner_pid, process_started: identity.process_started },
        ...(descendantPids ? { descendant_pids: descendantPids } : {}),
      };
    }
    throw new Error("Invalid native source identity");
  });
}

export function getWindowsSources(workerPath: string): Promise<WindowsSource[]> {
  return new Promise((resolve, reject) => {
    execFile(workerPath, ["--list-native-sources"], { windowsHide: true, timeout: 3_000, maxBuffer: 512 * 1024, encoding: "utf8" }, (error, stdout) => {
      // Never include subprocess errors/stdout: they can contain private window titles.
      if (error) { reject(new Error("Windows source discovery failed. Refresh sources to try again.")); return; }
      try { resolve(parseWindowsSources(stdout)); }
      catch { reject(new Error("Windows source discovery returned invalid data")); }
    });
  });
}
