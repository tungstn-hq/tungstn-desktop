import { execFile } from "child_process";

export interface MacosWindowIdentity {
  processId: number;
  bundleId: string | null;
}

const WINDOW_IDENTITIES_SCRIPT = `
ObjC.import("CoreGraphics");
ObjC.import("AppKit");
const windows = ObjC.deepUnwrap(
  ObjC.castRefToObject(
    $.CGWindowListCopyWindowInfo(
      $.kCGWindowListOptionAll,
      $.kCGNullWindowID,
    ),
  ),
);
const result = {};
for (const windowInfo of windows) {
  const windowId = windowInfo.kCGWindowNumber;
  const pid = windowInfo.kCGWindowOwnerPID;
  if (!windowId || !pid || result[windowId]) continue;
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
  const bundleId = app ? app.bundleIdentifier : null;
  result[windowId] = { processId: pid, bundleId: bundleId ? ObjC.unwrap(bundleId) : null };
}
console.log(JSON.stringify(result));
`;

export function parseMacosWindowIdentities(output: string): Map<number, MacosWindowIdentity> {
  const parsed: unknown = JSON.parse(output);
  const identities = new Map<number, MacosWindowIdentity>();
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return identities;
  for (const [windowId, value] of Object.entries(parsed)) {
    if (typeof value !== "object" || value === null) continue;
    const identity = value as Record<string, unknown>;
    if (typeof identity.processId !== "number" || !Number.isInteger(identity.processId) ||
      identity.processId <= 0 || identity.processId > 0x7fff_ffff) continue;
    const parsedWindowId = Number(windowId);
    if (/^[1-9]\d*$/.test(windowId) && Number.isSafeInteger(parsedWindowId) && parsedWindowId <= 0xffff_ffff) {
      identities.set(parsedWindowId, {
        processId: identity.processId,
        bundleId: typeof identity.bundleId === "string" ? identity.bundleId : null,
      });
    }
  }
  return identities;
}

export async function getMacosWindowIdentities(): Promise<Map<number, MacosWindowIdentity>> {
  if (process.platform !== "darwin") return new Map();
  return new Promise((resolve) => {
    execFile(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", WINDOW_IDENTITIES_SCRIPT],
      { timeout: 2_000, maxBuffer: 256 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          // Do not log the subprocess error: it can contain the entire source inventory.
          console.warn("[media] Window identity discovery failed");
          resolve(new Map());
          return;
        }
        try {
          resolve(parseMacosWindowIdentities(stdout.trim() || stderr.trim()));
        } catch {
          console.warn("[media] Window identity discovery returned invalid data");
          resolve(new Map());
        }
      },
    );
  });
}
