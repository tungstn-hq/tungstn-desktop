import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ExternalThemeColorMap,
  ExternalThemeFilePayload,
  ExternalThemeFileState,
  ExternalThemeTemplateSeed,
} from "./preload-api";

export const MAX_EXTERNAL_THEME_FILE_BYTES = 16 * 1024;
export const DEFAULT_EXTERNAL_THEME_DEBOUNCE_MS = 100;

export const EXTERNAL_THEME_COLOR_KEYS = [
  "primary",
  "background",
  "card",
  "sidebar",
  "border",
  "destructive",
  "success",
  "warning",
] as const;

const HEX_6_RE = /^#[0-9a-f]{6}$/i;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;
const MAX_THEME_NAME_LENGTH = 64;

const DEFAULT_STARTER_DARK_COLORS: Required<
  Pick<ExternalThemeColorMap, "primary" | "background" | "card" | "sidebar" | "border">
> = {
  primary: "#5b7cfa",
  background: "#09090b",
  card: "#141418",
  sidebar: "#070709",
  border: "#2e2e34",
};

const DEFAULT_STARTER_LIGHT_COLORS: Required<
  Pick<ExternalThemeColorMap, "primary" | "background" | "card" | "sidebar" | "border">
> = {
  primary: "#3b68d8",
  background: "#fafafa",
  card: "#ffffff",
  sidebar: "#f3f3f5",
  border: "#d8d8de",
};

export interface ResolveExternalThemeFilePathOptions {
  platform: NodeJS.Platform;
  userDataDir: string;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
}

export function resolveExternalThemeFilePath(
  options: ResolveExternalThemeFilePathOptions,
): string {
  if (options.platform === "linux") {
    const env = options.env ?? process.env;
    const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
    const configBase =
      xdgConfigHome && path.isAbsolute(xdgConfigHome)
        ? xdgConfigHome
        : path.join(options.homedir ?? os.homedir(), ".config");
    return path.join(configBase, "tungstn", "theme.json");
  }
  return path.join(options.userDataDir, "theme.json");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeThemeName(raw: string): string | undefined {
  const cleaned = raw
    .replace(CONTROL_CHARS_RE, "")
    .trim()
    .slice(0, MAX_THEME_NAME_LENGTH)
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

type ColorSectionResult =
  | { ok: true; map: ExternalThemeColorMap | undefined; count: number }
  | { ok: false; error: string };

function validateColorSection(
  rawSection: unknown,
  sectionName: "colors" | "dark" | "light",
): ColorSectionResult {
  if (rawSection === undefined) {
    return { ok: true, map: undefined, count: 0 };
  }
  if (!isPlainObject(rawSection)) {
    return {
      ok: false,
      error: `Invalid theme.json "${sectionName}" section; expected an object.`,
    };
  }

  const map: ExternalThemeColorMap = {};
  let count = 0;
  for (const key of EXTERNAL_THEME_COLOR_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(rawSection, key)) continue;
    const rawValue = rawSection[key];
    if (rawValue === undefined) continue;
    if (typeof rawValue !== "string" || !HEX_6_RE.test(rawValue)) {
      return {
        ok: false,
        error: `Invalid color for "${sectionName}.${key}"; expected #rrggbb hex.`,
      };
    }
    map[key] = rawValue.toLowerCase();
    count += 1;
  }

  return {
    ok: true,
    map: count > 0 ? map : undefined,
    count,
  };
}

export function parseExternalThemeJson(
  rawText: string,
  filePath: string,
): ExternalThemeFileState {
  const text = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      status: "invalid",
      filePath,
      error: "Invalid JSON in theme.json.",
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      status: "invalid",
      filePath,
      error: "theme.json root must be a JSON object.",
    };
  }

  if (parsed.version !== 1) {
    return {
      status: "invalid",
      filePath,
      error: "Unsupported theme.json version; expected 1.",
    };
  }

  let name: string | undefined;
  if (parsed.name !== undefined) {
    if (typeof parsed.name !== "string") {
      return {
        status: "invalid",
        filePath,
        error: "Invalid theme.json name; expected a string.",
      };
    }
    name = sanitizeThemeName(parsed.name);
  }

  let polarity: "dark" | "light" | undefined;
  if (parsed.polarity !== undefined) {
    if (parsed.polarity !== "dark" && parsed.polarity !== "light") {
      return {
        status: "invalid",
        filePath,
        error: 'Invalid theme.json polarity; expected "dark" or "light".',
      };
    }
    polarity = parsed.polarity;
  }

  const colorsResult = validateColorSection(parsed.colors, "colors");
  if (!colorsResult.ok) {
    return { status: "invalid", filePath, error: colorsResult.error };
  }

  const darkResult = validateColorSection(parsed.dark, "dark");
  if (!darkResult.ok) {
    return { status: "invalid", filePath, error: darkResult.error };
  }

  const lightResult = validateColorSection(parsed.light, "light");
  if (!lightResult.ok) {
    return { status: "invalid", filePath, error: lightResult.error };
  }

  const totalColors = colorsResult.count + darkResult.count + lightResult.count;
  if (totalColors === 0) {
    return {
      status: "invalid",
      filePath,
      error: "theme.json must define at least one valid color.",
    };
  }

  const theme: ExternalThemeFilePayload = {
    version: 1,
    ...(name !== undefined ? { name } : {}),
    ...(polarity !== undefined ? { polarity } : {}),
    ...(colorsResult.map !== undefined ? { colors: colorsResult.map } : {}),
    ...(darkResult.map !== undefined ? { dark: darkResult.map } : {}),
    ...(lightResult.map !== undefined ? { light: lightResult.map } : {}),
  };

  return {
    status: "valid",
    filePath,
    theme,
  };
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export async function readExternalThemeFile(
  filePath: string,
): Promise<ExternalThemeFileState> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(filePath);
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: "missing", filePath };
    }
    if (code === "ELOOP") {
      return {
        status: "invalid",
        filePath,
        error: "External theme path has too many symbolic links.",
      };
    }
    return {
      status: "invalid",
      filePath,
      error: "Unable to read external theme file.",
    };
  }

  if (!stat.isFile()) {
    return {
      status: "invalid",
      filePath,
      error: "External theme path must be a regular file.",
    };
  }

  if (stat.size > MAX_EXTERNAL_THEME_FILE_BYTES) {
    return {
      status: "invalid",
      filePath,
      error: "External theme file exceeds the 16 KiB limit.",
    };
  }

  let handle: fs.promises.FileHandle;
  try {
    const openFlags =
      typeof fs.constants.O_NONBLOCK === "number"
        ? fs.constants.O_RDONLY | fs.constants.O_NONBLOCK
        : "r";
    handle = await fs.promises.open(filePath, openFlags);
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: "missing", filePath };
    }
    if (code === "ENXIO" || code === "EAGAIN") {
      return {
        status: "invalid",
        filePath,
        error: "External theme path must be a regular file.",
      };
    }
    return {
      status: "invalid",
      filePath,
      error: "Unable to read external theme file.",
    };
  }

  try {
    const handleStat = await handle.stat();
    if (!handleStat.isFile()) {
      return {
        status: "invalid",
        filePath,
        error: "External theme path must be a regular file.",
      };
    }
    if (handleStat.size > MAX_EXTERNAL_THEME_FILE_BYTES) {
      return {
        status: "invalid",
        filePath,
        error: "External theme file exceeds the 16 KiB limit.",
      };
    }

    const buffer = Buffer.alloc(MAX_EXTERNAL_THEME_FILE_BYTES + 1);
    let totalBytes = 0;
    while (totalBytes < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        totalBytes,
        buffer.length - totalBytes,
        null,
      );
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
    }

    if (totalBytes > MAX_EXTERNAL_THEME_FILE_BYTES) {
      return {
        status: "invalid",
        filePath,
        error: "External theme file exceeds the 16 KiB limit.",
      };
    }

    const rawText = buffer.subarray(0, totalBytes).toString("utf8");
    return parseExternalThemeJson(rawText, filePath);
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: "missing", filePath };
    }
    return {
      status: "invalid",
      filePath,
      error: "Unable to read external theme file.",
    };
  } finally {
    await handle.close().catch(() => {});
  }
}

export function buildStarterExternalThemePayload(
  rawSeed?: unknown,
  fallbackPolarity: "dark" | "light" = "dark",
): ExternalThemeFilePayload {
  const seed = isPlainObject(rawSeed) ? (rawSeed as ExternalThemeTemplateSeed) : undefined;
  const polarity: "dark" | "light" =
    seed?.polarity === "dark" || seed?.polarity === "light"
      ? seed.polarity
      : fallbackPolarity;

  const seedName = typeof seed?.name === "string" ? sanitizeThemeName(seed.name) : undefined;
  const name = seedName ?? "Custom";

  const defaults =
    polarity === "light" ? DEFAULT_STARTER_LIGHT_COLORS : DEFAULT_STARTER_DARK_COLORS;
  const colors: ExternalThemeColorMap = { ...defaults };

  if (seed?.colors && isPlainObject(seed.colors)) {
    for (const key of EXTERNAL_THEME_COLOR_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(seed.colors, key)) continue;
      const rawValue = (seed.colors as Record<string, unknown>)[key];
      if (typeof rawValue === "string" && HEX_6_RE.test(rawValue)) {
        colors[key] = rawValue.toLowerCase();
      }
    }
  }

  return {
    version: 1,
    name,
    polarity,
    colors,
  };
}

export async function createStarterExternalThemeFile(
  filePath: string,
  rawSeed?: unknown,
  fallbackPolarity: "dark" | "light" = "dark",
): Promise<{ created: boolean; filePath: string }> {
  const parentDir = path.dirname(filePath);
  await fs.promises.mkdir(parentDir, { recursive: true, mode: 0o700 });

  const payload = buildStarterExternalThemePayload(rawSeed, fallbackPolarity);
  const content = `${JSON.stringify(payload, null, 2)}\n`;

  try {
    await fs.promises.writeFile(filePath, content, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    return { created: true, filePath };
  } catch (error) {
    if (getErrnoCode(error) === "EEXIST") {
      return { created: false, filePath };
    }
    throw error;
  }
}

export interface ExternalThemeFileServiceOptions {
  filePath: string;
  debounceMs?: number;
  onChange: (state: ExternalThemeFileState) => void;
}

export class ExternalThemeFileWatcher {
  readonly filePath: string;
  private readonly parentDir: string;
  private readonly targetFilename: string;
  private readonly parentDirName: string;
  private readonly debounceMs: number;
  private readonly onChange: (state: ExternalThemeFileState) => void;
  private state: ExternalThemeFileState;
  private lastSerializedState: string | null = null;
  private watcher: fs.FSWatcher | null = null;
  private watchedParentIdentity: {
    dev: bigint;
    ino: bigint;
    birthtimeNs: bigint;
  } | null = null;
  private watcherNeedsReattach = false;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlightStart: Promise<ExternalThemeFileState> | null = null;
  private readGeneration = 0;
  private started = false;
  private disposed = false;

  constructor(options: ExternalThemeFileServiceOptions) {
    this.filePath = options.filePath;
    this.parentDir = path.dirname(options.filePath);
    this.targetFilename = path.basename(options.filePath);
    this.parentDirName = path.basename(this.parentDir);
    this.debounceMs = options.debounceMs ?? DEFAULT_EXTERNAL_THEME_DEBOUNCE_MS;
    this.onChange = options.onChange;
    this.state = { status: "missing", filePath: options.filePath };
  }

  getState(): ExternalThemeFileState {
    return this.state;
  }

  isWatching(): boolean {
    return this.watcher !== null;
  }

  start(): Promise<ExternalThemeFileState> {
    if (this.disposed) return Promise.resolve(this.state);
    if (this.inFlightStart) return this.inFlightStart;
    if (this.started) return Promise.resolve(this.state);
    this.started = true;
    const promise = this.refresh({ notify: true, attachWatcher: true }).finally(() => {
      if (this.inFlightStart === promise) {
        this.inFlightStart = null;
      }
    });
    this.inFlightStart = promise;
    return promise;
  }

  async ensureLoaded(): Promise<ExternalThemeFileState> {
    if (this.disposed) return this.state;
    if (!this.started) {
      return this.start();
    }
    if (this.inFlightStart) {
      return this.inFlightStart;
    }
    if (!this.disposed && this.watcher === null) {
      await this.refresh({ notify: false, attachWatcher: true });
    }
    return this.state;
  }

  reload(): Promise<ExternalThemeFileState> {
    if (this.disposed) return Promise.resolve(this.state);
    this.clearDebounceTimer();
    this.started = true;
    this.watcherNeedsReattach = true;
    const promise = this.refresh({ notify: true, attachWatcher: true }).finally(() => {
      if (this.inFlightStart === promise) {
        this.inFlightStart = null;
      }
    });
    this.inFlightStart = promise;
    return promise;
  }

  dispose(): void {
    this.disposed = true;
    this.watcherNeedsReattach = false;
    this.clearDebounceTimer();
    this.closeWatcher();
  }

  private clearDebounceTimer(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private closeWatcher(): void {
    const existing = this.watcher;
    this.watcher = null;
    this.watchedParentIdentity = null;
    if (existing) {
      try {
        existing.close();
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  private tryAttachWatcher(): void {
    if (this.disposed) return;

    let parentStat: fs.BigIntStats;
    try {
      parentStat = fs.statSync(this.parentDir, { bigint: true });
    } catch {
      this.watcherNeedsReattach = false;
      this.closeWatcher();
      return;
    }

    if (!parentStat.isDirectory()) {
      this.watcherNeedsReattach = false;
      this.closeWatcher();
      return;
    }

    if (
      !this.watcherNeedsReattach
      && this.watcher !== null
      && this.watchedParentIdentity !== null
      && this.watchedParentIdentity.dev === parentStat.dev
      && this.watchedParentIdentity.ino === parentStat.ino
      && this.watchedParentIdentity.birthtimeNs === parentStat.birthtimeNs
    ) {
      return;
    }

    this.closeWatcher();

    try {
      const watcher = fs.watch(this.parentDir, { persistent: false }, (eventType, filename) => {
        if (this.disposed || this.watcher !== watcher) return;
        const name = filename === null ? null : String(filename);
        if (name !== null && name !== this.targetFilename && name !== this.parentDirName) {
          return;
        }
        if (eventType === "rename") {
          // On Linux inotify, deleting and recreating the watched directory
          // invalidates the watch descriptor without emitting close/error, and
          // filesystems such as ext4 can reuse the exact same inode number and
          // coarse birthtime. Force a fresh watcher on the debounced refresh so
          // subsequent edits inside the recreated directory are never dropped.
          this.watcherNeedsReattach = true;
        }
        this.scheduleRefresh();
      });

      watcher.on("close", () => {
        if (this.watcher === watcher) {
          this.watcher = null;
          this.watchedParentIdentity = null;
        }
      });

      watcher.on("error", () => {
        if (this.disposed || this.watcher !== watcher) {
          return;
        }
        this.closeWatcher();
        this.watcherNeedsReattach = true;
        void this.refresh({ notify: true, attachWatcher: true });
      });

      this.watcher = watcher;
      this.watchedParentIdentity = {
        dev: parentStat.dev,
        ino: parentStat.ino,
        birthtimeNs: parentStat.birthtimeNs,
      };
      this.watcherNeedsReattach = false;
    } catch {
      this.closeWatcher();
      this.watcherNeedsReattach = true;
    }
  }

  private scheduleRefresh(): void {
    if (this.disposed) return;
    this.clearDebounceTimer();
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.refresh({ notify: true, attachWatcher: true });
    }, this.debounceMs);
  }

  private async refresh(options: {
    notify: boolean;
    attachWatcher: boolean;
  }): Promise<ExternalThemeFileState> {
    if (this.disposed) return this.state;
    if (options.attachWatcher) {
      this.tryAttachWatcher();
    }

    const generation = ++this.readGeneration;
    const nextState = await readExternalThemeFile(this.filePath);
    if (this.disposed || generation !== this.readGeneration) {
      return this.state;
    }

    if (this.watcher !== null || this.watcherNeedsReattach) {
      this.tryAttachWatcher();
    }

    const serialized = JSON.stringify(nextState);
    const changed = serialized !== this.lastSerializedState;
    this.state = nextState;
    this.lastSerializedState = serialized;

    if (changed && options.notify) {
      this.onChange(nextState);
    }

    return nextState;
  }
}
