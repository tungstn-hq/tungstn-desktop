import {
  app,
  ipcMain,
  nativeTheme,
  systemPreferences,
  type BrowserWindow,
  type IpcMainInvokeEvent,
} from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerAllowedIpcHandler } from "./ipc-allowlist";
import {
  createStarterExternalThemeFile,
  ExternalThemeFileWatcher,
  resolveExternalThemeFilePath,
} from "./external-theme-file";
import type {
  CreateExternalThemeTemplateResult,
  ExternalThemeFileState,
  RestartAppResult,
  SystemThemeSnapshot,
  SystemThemeSurfaces,
  WindowThemeUpdate,
} from "./preload-api";
import {
  detectTransparentMaterialCapabilities,
  isTransparentMaterialEffective,
  resolveInitialWindowAppearance,
  TRANSPARENT_WINDOW_BACKGROUND,
  type InitialWindowAppearance,
} from "./transparent-material-policy";

const DEFAULT_DARK_BACKGROUND = "#09090b";
const DEFAULT_LIGHT_BACKGROUND = "#fafafa";
const WINDOW_THEME_FILENAME = "window-theme.json";
const HEX_6_RE = /^#[0-9a-f]{6}$/i;
const RGBA_8_NO_HASH_RE = /^[0-9a-f]{8}$/i;
const MACOS_HEX_RE = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i;

export interface SystemThemeNativeThemeLike {
  shouldUseDarkColors: boolean;
  inForcedColorsMode?: boolean;
  shouldUseHighContrastColors?: boolean;
  prefersReducedTransparency?: boolean;
  themeSource: "system" | "light" | "dark";
  on(event: "updated", listener: () => void): unknown;
  off(event: "updated", listener: () => void): unknown;
}

export interface SystemThemePreferencesLike {
  getAccentColor?: () => string;
  getColor?: (color: string) => string;
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  subscribeNotification?: (event: string, callback: () => void) => number;
  unsubscribeNotification?: (id: number) => void;
}

export interface SystemThemeSnapshotDeps {
  platform: NodeJS.Platform;
  osRelease?: string;
  isWaylandSession?: boolean;
  isForcedX11?: boolean;
  windowTransparent?: boolean;
  nativeTheme: Pick<
    SystemThemeNativeThemeLike,
    | "shouldUseDarkColors"
    | "inForcedColorsMode"
    | "shouldUseHighContrastColors"
    | "prefersReducedTransparency"
  >;
  systemPreferences: Pick<SystemThemePreferencesLike, "getAccentColor" | "getColor">;
  externalTheme?: ExternalThemeFileState | null;
}

export function supportsExternalThemeFile(platform: NodeJS.Platform): boolean {
  return platform === "linux";
}

export function normalizePlatform(platform: NodeJS.Platform): SystemThemeSnapshot["platform"] {
  if (platform === "win32" || platform === "darwin" || platform === "linux") {
    return platform;
  }
  return "other";
}

export function normalizeAccentColor(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!RGBA_8_NO_HASH_RE.test(trimmed)) return null;
  return `#${trimmed.slice(0, 6).toLowerCase()}`;
}

function compositeHexOverBackdrop(
  fgHex: string,
  alphaByte: number,
  backdropHex: string,
): string {
  const alpha = alphaByte / 255;
  const invAlpha = 1 - alpha;
  const fgR = Number.parseInt(fgHex.slice(1, 3), 16);
  const fgG = Number.parseInt(fgHex.slice(3, 5), 16);
  const fgB = Number.parseInt(fgHex.slice(5, 7), 16);
  const bgR = Number.parseInt(backdropHex.slice(1, 3), 16);
  const bgG = Number.parseInt(backdropHex.slice(3, 5), 16);
  const bgB = Number.parseInt(backdropHex.slice(5, 7), 16);
  const toHex = (channel: number) =>
    Math.min(255, Math.max(0, Math.round(channel)))
      .toString(16)
      .padStart(2, "0");
  return `#${toHex(fgR * alpha + bgR * invAlpha)}${toHex(fgG * alpha + bgG * invAlpha)}${toHex(fgB * alpha + bgB * invAlpha)}`;
}

export function normalizeMacOsSurfaceColor(
  raw: unknown,
  backdropHex?: string,
): string | null {
  if (typeof raw !== "string") return null;
  const match = MACOS_HEX_RE.exec(raw.trim());
  if (!match?.[1]) return null;
  const rgbHex = `#${match[1].toLowerCase()}`;
  const alphaHex = match[2]?.toLowerCase();
  if (!alphaHex || alphaHex === "ff") {
    return rgbHex;
  }
  const alphaByte = Number.parseInt(alphaHex, 16);
  if (alphaByte <= 0) {
    return null;
  }
  if (backdropHex && HEX_6_RE.test(backdropHex)) {
    return compositeHexOverBackdrop(rgbHex, alphaByte, backdropHex.toLowerCase());
  }
  return `${rgbHex}${alphaHex}`;
}

export function isValidWindowBackgroundHex(value: unknown): value is string {
  return typeof value === "string" && HEX_6_RE.test(value);
}

export function isValidThemeSource(value: unknown): value is WindowThemeUpdate["themeSource"] {
  return value === "system" || value === "light" || value === "dark";
}

export function parseWindowThemeUpdate(value: unknown): WindowThemeUpdate | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as Partial<WindowThemeUpdate>;
  if (!isValidThemeSource(candidate.themeSource)) return null;
  if (!isValidWindowBackgroundHex(candidate.backgroundColorHex)) return null;
  if (
    candidate.transparentMaterial !== undefined
    && typeof candidate.transparentMaterial !== "boolean"
  ) {
    return null;
  }
  return {
    themeSource: candidate.themeSource,
    backgroundColorHex: candidate.backgroundColorHex.toLowerCase(),
    transparentMaterial: candidate.transparentMaterial ?? false,
  };
}

function readMacOsSurfaces(
  prefs: Pick<SystemThemePreferencesLike, "getColor">,
  shouldUseDarkColors: boolean,
): SystemThemeSurfaces | null {
  if (typeof prefs.getColor !== "function") return null;

  const fallbackBackdrop = shouldUseDarkColors
    ? DEFAULT_DARK_BACKGROUND
    : DEFAULT_LIGHT_BACKGROUND;

  const readKey = (key: string, backdropHex: string): string | undefined => {
    try {
      const normalized = normalizeMacOsSurfaceColor(prefs.getColor?.(key), backdropHex);
      return normalized ?? undefined;
    } catch {
      return undefined;
    }
  };

  const windowBackground = readKey("window-background", fallbackBackdrop);
  const surfaceBackdrop = windowBackground ?? fallbackBackdrop;
  const controlBackground = readKey("control-background", surfaceBackdrop);
  const underPageBackground = readKey("under-page-background", surfaceBackdrop);
  const separator = readKey("separator", surfaceBackdrop);

  if (!windowBackground && !controlBackground && !underPageBackground && !separator) {
    return null;
  }

  return {
    ...(windowBackground ? { windowBackground } : {}),
    ...(controlBackground ? { controlBackground } : {}),
    ...(underPageBackground ? { underPageBackground } : {}),
    ...(separator ? { separator } : {}),
  };
}

export function readSystemThemeSnapshot(deps: SystemThemeSnapshotDeps): SystemThemeSnapshot {
  const platform = normalizePlatform(deps.platform);

  let accentColor: string | null = null;
  if (typeof deps.systemPreferences.getAccentColor === "function") {
    try {
      accentColor = normalizeAccentColor(deps.systemPreferences.getAccentColor());
    } catch {
      accentColor = null;
    }
  }

  const shouldUseDarkColors = Boolean(deps.nativeTheme.shouldUseDarkColors);

  // Only read NSColor surfaces on macOS. On Linux `getColor` is compiled out,
  // and on Windows Win32 `GetSysColor` returns light-mode white even in Dark Mode.
  const surfaces = platform === "darwin"
    ? readMacOsSurfaces(deps.systemPreferences, shouldUseDarkColors)
    : null;
  const transparentMaterial = detectTransparentMaterialCapabilities({
    platform,
    osRelease: deps.osRelease,
    isWaylandSession: deps.isWaylandSession,
    isForcedX11: deps.isForcedX11,
    windowTransparent: deps.windowTransparent,
  });

  return {
    platform,
    shouldUseDarkColors,
    inForcedColorsMode: Boolean(deps.nativeTheme.inForcedColorsMode),
    shouldUseHighContrastColors: Boolean(deps.nativeTheme.shouldUseHighContrastColors),
    prefersReducedTransparency: Boolean(deps.nativeTheme.prefersReducedTransparency),
    accentColor,
    surfaces,
    supportsSystemColors: accentColor !== null || surfaces !== null,
    externalTheme: platform === "linux" ? (deps.externalTheme ?? null) : null,
    transparentMaterial,
  };
}

export function readPersistedWindowTheme(userDataDir: string): WindowThemeUpdate | null {
  try {
    const filePath = path.join(userDataDir, WINDOW_THEME_FILENAME);
    const raw = fs.readFileSync(filePath, "utf8");
    return parseWindowThemeUpdate(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function persistWindowTheme(userDataDir: string, update: WindowThemeUpdate): void {
  try {
    const filePath = path.join(userDataDir, WINDOW_THEME_FILENAME);
    const tempPath = `${filePath}.${process.pid}.tmp`;
    const normalized: WindowThemeUpdate = {
      themeSource: update.themeSource,
      backgroundColorHex: update.backgroundColorHex.toLowerCase(),
      transparentMaterial: Boolean(update.transparentMaterial),
    };
    fs.writeFileSync(tempPath, `${JSON.stringify(normalized)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tempPath, filePath);
  } catch {
    // Best-effort persistence for startup flash avoidance; ignore disk errors.
  }
}

export interface SystemThemeServiceOptions {
  getMainWindow: () => BrowserWindow | null;
  isTrustedIpcSender: (event: IpcMainInvokeEvent) => boolean;
  isTrustedFrame?: (window: BrowserWindow) => boolean;
  userDataDir?: () => string;
  platform?: NodeJS.Platform;
  osRelease?: string;
  isWaylandSession?: boolean;
  isForcedX11?: boolean;
  isDev?: boolean;
  hasActiveTransfers?: () => boolean;
  requestRelaunch?: () => Promise<boolean>;
  nativeTheme?: SystemThemeNativeThemeLike;
  systemPreferences?: SystemThemePreferencesLike;
  themeFilePath?: string;
  externalThemeDebounceMs?: number;
}

export class SystemThemeService {
  private readonly getMainWindow: () => BrowserWindow | null;
  private readonly isTrustedIpcSender: (event: IpcMainInvokeEvent) => boolean;
  private readonly isTrustedFrame?: (window: BrowserWindow) => boolean;
  private readonly getUserDataDir: () => string;
  private readonly platform: NodeJS.Platform;
  private readonly osRelease: string;
  private readonly isWaylandSession: boolean;
  private readonly isForcedX11: boolean;
  private readonly isDev: boolean;
  private readonly hasActiveTransfers?: () => boolean;
  private readonly requestRelaunch?: () => Promise<boolean>;
  private readonly nativeThemeRef: SystemThemeNativeThemeLike;
  private readonly systemPreferencesRef: SystemThemePreferencesLike;
  private readonly explicitThemeFilePath?: string;
  private readonly externalThemeDebounceMs?: number;
  private externalThemeWatcher: ExternalThemeFileWatcher | null = null;
  private lastSerializedSnapshot: string | null = null;
  private appleColorSubscriptionId: number | null = null;
  private subscribed = false;
  private windowTransparent = false;
  private lastWindowThemeUpdate: WindowThemeUpdate | null = null;
  private appliedMaterial: "vibrancy" | "acrylic" | "none" = "none";
  private applyingWindowTheme = false;
  private relaunchInFlight: Promise<RestartAppResult> | null = null;

  private readonly handleSystemThemeChanged = (): void => {
    this.broadcastSnapshot();
  };

  private readonly handleNativeThemeUpdated = (): void => {
    if (!this.applyingWindowTheme) {
      this.applyActiveWindowMaterial();
    }
    this.broadcastSnapshot();
  };

  constructor(options: SystemThemeServiceOptions) {
    this.getMainWindow = options.getMainWindow;
    this.isTrustedIpcSender = options.isTrustedIpcSender;
    this.isTrustedFrame = options.isTrustedFrame;
    this.getUserDataDir = options.userDataDir ?? (() => app.getPath("userData"));
    this.platform = options.platform ?? process.platform;
    this.osRelease = options.osRelease ?? (this.platform === process.platform ? os.release() : "");
    this.isWaylandSession = Boolean(options.isWaylandSession);
    this.isForcedX11 = Boolean(options.isForcedX11);
    this.isDev = Boolean(options.isDev);
    this.hasActiveTransfers = options.hasActiveTransfers;
    this.requestRelaunch = options.requestRelaunch;
    this.nativeThemeRef = options.nativeTheme ?? (nativeTheme as unknown as SystemThemeNativeThemeLike);
    this.systemPreferencesRef =
      options.systemPreferences ?? (systemPreferences as unknown as SystemThemePreferencesLike);
    this.explicitThemeFilePath = options.themeFilePath;
    this.externalThemeDebounceMs = options.externalThemeDebounceMs;
  }

  private getCapabilities() {
    return detectTransparentMaterialCapabilities({
      platform: normalizePlatform(this.platform),
      osRelease: this.osRelease,
      isWaylandSession: this.isWaylandSession,
      isForcedX11: this.isForcedX11,
      windowTransparent: this.windowTransparent,
    });
  }

  private getExternalThemeWatcher(): ExternalThemeFileWatcher | null {
    if (!supportsExternalThemeFile(this.platform)) {
      return null;
    }
    if (!this.externalThemeWatcher) {
      const filePath = this.explicitThemeFilePath ?? resolveExternalThemeFilePath({
        platform: this.platform,
        userDataDir: this.getUserDataDir(),
      });
      this.externalThemeWatcher = new ExternalThemeFileWatcher({
        filePath,
        debounceMs: this.externalThemeDebounceMs,
        onChange: this.handleSystemThemeChanged,
      });
    }
    return this.externalThemeWatcher;
  }

  getInitialWindowAppearance(): InitialWindowAppearance {
    const persisted = readPersistedWindowTheme(this.getUserDataDir());
    if (persisted) {
      this.lastWindowThemeUpdate = persisted;
      if (this.nativeThemeRef.themeSource !== persisted.themeSource) {
        this.nativeThemeRef.themeSource = persisted.themeSource;
      }
    }
    let opaqueBackgroundHex: string;
    if (persisted) {
      opaqueBackgroundHex = persisted.backgroundColorHex;
    } else if (this.nativeThemeRef.shouldUseDarkColors) {
      opaqueBackgroundHex = DEFAULT_DARK_BACKGROUND;
    } else {
      opaqueBackgroundHex = DEFAULT_LIGHT_BACKGROUND;
    }

    const capabilities = detectTransparentMaterialCapabilities({
      platform: normalizePlatform(this.platform),
      osRelease: this.osRelease,
      isWaylandSession: this.isWaylandSession,
      isForcedX11: this.isForcedX11,
      windowTransparent: false,
    });
    const appearance = resolveInitialWindowAppearance({
      opaqueBackgroundHex,
      requested: Boolean(persisted?.transparentMaterial),
      capabilities,
      prefersReducedTransparency: Boolean(this.nativeThemeRef.prefersReducedTransparency),
      inForcedColorsMode: Boolean(this.nativeThemeRef.inForcedColorsMode),
    });

    this.windowTransparent = Boolean(appearance.transparent);
    if (appearance.vibrancy) {
      this.appliedMaterial = "vibrancy";
    } else if (appearance.backgroundMaterial === "acrylic") {
      this.appliedMaterial = "acrylic";
    } else {
      this.appliedMaterial = "none";
    }
    return appearance;
  }

  getInitialBackgroundColor(): string {
    return this.getInitialWindowAppearance().backgroundColor;
  }

  getSnapshot(): SystemThemeSnapshot {
    return readSystemThemeSnapshot({
      platform: this.platform,
      osRelease: this.osRelease,
      isWaylandSession: this.isWaylandSession,
      isForcedX11: this.isForcedX11,
      windowTransparent: this.windowTransparent,
      nativeTheme: this.nativeThemeRef,
      systemPreferences: this.systemPreferencesRef,
      externalTheme: this.getExternalThemeWatcher()?.getState() ?? null,
    });
  }

  async reloadExternalThemeFile(): Promise<SystemThemeSnapshot> {
    const watcher = this.getExternalThemeWatcher();
    if (watcher) {
      await watcher.reload();
    }
    const snapshot = this.getSnapshot();
    this.lastSerializedSnapshot = JSON.stringify(snapshot);
    return snapshot;
  }

  async createExternalThemeTemplate(rawSeed?: unknown): Promise<CreateExternalThemeTemplateResult> {
    const watcher = this.getExternalThemeWatcher();
    if (!watcher) {
      throw new Error("External theme file is only supported on Linux");
    }
    const fallbackPolarity = this.nativeThemeRef.shouldUseDarkColors ? "dark" : "light";
    const { created, filePath } = await createStarterExternalThemeFile(
      watcher.filePath,
      rawSeed,
      fallbackPolarity,
    );
    await watcher.reload();
    const snapshot = this.getSnapshot();
    this.lastSerializedSnapshot = JSON.stringify(snapshot);
    return { created, filePath, snapshot };
  }

  private applyActiveWindowMaterial(update?: WindowThemeUpdate): void {
    const win = this.getMainWindow();
    if (!win || win.isDestroyed()) return;

    const resolvedUpdate = update ?? this.lastWindowThemeUpdate;
    if (!resolvedUpdate) return;

    const capabilities = this.getCapabilities();
    const effective = isTransparentMaterialEffective({
      requested: Boolean(resolvedUpdate.transparentMaterial),
      capabilities,
      prefersReducedTransparency: Boolean(this.nativeThemeRef.prefersReducedTransparency),
      inForcedColorsMode: Boolean(this.nativeThemeRef.inForcedColorsMode),
    });

    if (capabilities.backend === "macos-vibrancy") {
      if (effective) {
        win.setBackgroundColor(TRANSPARENT_WINDOW_BACKGROUND);
        if (typeof win.setVibrancy === "function") {
          win.setVibrancy("sidebar");
        }
        this.appliedMaterial = "vibrancy";
      } else {
        if (this.appliedMaterial === "vibrancy" && typeof win.setVibrancy === "function") {
          win.setVibrancy(null);
        }
        this.appliedMaterial = "none";
        win.setBackgroundColor(resolvedUpdate.backgroundColorHex);
      }
      return;
    }

    if (capabilities.backend === "windows-acrylic") {
      if (effective) {
        win.setBackgroundColor(TRANSPARENT_WINDOW_BACKGROUND);
        if (typeof win.setBackgroundMaterial === "function") {
          win.setBackgroundMaterial("acrylic");
        }
        this.appliedMaterial = "acrylic";
      } else {
        if (this.appliedMaterial === "acrylic" && typeof win.setBackgroundMaterial === "function") {
          win.setBackgroundMaterial("none");
        }
        this.appliedMaterial = "none";
        win.setBackgroundColor(resolvedUpdate.backgroundColorHex);
      }
      return;
    }

    if (capabilities.backend === "linux-wayland-alpha") {
      if (!this.windowTransparent) {
        win.setBackgroundColor(resolvedUpdate.backgroundColorHex);
      }
      return;
    }

    win.setBackgroundColor(resolvedUpdate.backgroundColorHex);
  }

  applyWindowThemeUpdate(rawUpdate: unknown): SystemThemeSnapshot {
    const update = parseWindowThemeUpdate(rawUpdate);
    if (!update) {
      throw new Error("Invalid window theme update");
    }

    this.lastWindowThemeUpdate = update;
    this.applyingWindowTheme = true;
    try {
      if (this.nativeThemeRef.themeSource !== update.themeSource) {
        this.nativeThemeRef.themeSource = update.themeSource;
      }
      this.applyActiveWindowMaterial(update);
    } finally {
      this.applyingWindowTheme = false;
    }

    persistWindowTheme(this.getUserDataDir(), update);

    const snapshot = this.getSnapshot();
    this.lastSerializedSnapshot = JSON.stringify(snapshot);
    return snapshot;
  }

  restartForWindowTheme(): Promise<RestartAppResult> {
    if (this.relaunchInFlight) {
      return this.relaunchInFlight;
    }
    if (this.isDev) {
      return Promise.resolve({ started: false, reason: "dev-mode" });
    }
    if (!this.requestRelaunch) {
      return Promise.resolve({ started: false, reason: "unavailable" });
    }
    if (this.hasActiveTransfers?.()) {
      return Promise.resolve({ started: false, reason: "active-transfers" });
    }

    const promise = this.requestRelaunch()
      .then((started): RestartAppResult => (started ? { started: true } : { started: false }))
      .catch((): RestartAppResult => ({ started: false, reason: "unavailable" }))
      .finally(() => {
        if (this.relaunchInFlight === promise) {
          this.relaunchInFlight = null;
        }
      });
    this.relaunchInFlight = promise;
    return promise;
  }

  registerIpc(): void {
    registerAllowedIpcHandler(
      (channel, listener) => ipcMain.handle(channel, listener),
      "get-system-theme-colors",
      async (event) => {
        if (!this.isTrustedIpcSender(event)) {
          throw new Error("Blocked IPC call from untrusted sender");
        }
        await this.getExternalThemeWatcher()?.ensureLoaded();
        const snapshot = this.getSnapshot();
        this.lastSerializedSnapshot = JSON.stringify(snapshot);
        return snapshot;
      },
    );

    registerAllowedIpcHandler(
      (channel, listener) => ipcMain.handle(channel, listener),
      "set-window-theme",
      async (event, rawUpdate: unknown) => {
        if (!this.isTrustedIpcSender(event)) {
          throw new Error("Blocked IPC call from untrusted sender");
        }
        this.applyWindowThemeUpdate(rawUpdate);
        await this.getExternalThemeWatcher()?.ensureLoaded();
        const snapshot = this.getSnapshot();
        this.lastSerializedSnapshot = JSON.stringify(snapshot);
        return snapshot;
      },
    );

    registerAllowedIpcHandler(
      (channel, listener) => ipcMain.handle(channel, listener),
      "reload-external-theme-file",
      async (event) => {
        if (!this.isTrustedIpcSender(event)) {
          throw new Error("Blocked IPC call from untrusted sender");
        }
        return this.reloadExternalThemeFile();
      },
    );

    registerAllowedIpcHandler(
      (channel, listener) => ipcMain.handle(channel, listener),
      "create-external-theme-template",
      async (event, rawSeed?: unknown) => {
        if (!this.isTrustedIpcSender(event)) {
          throw new Error("Blocked IPC call from untrusted sender");
        }
        return this.createExternalThemeTemplate(rawSeed);
      },
    );

    registerAllowedIpcHandler(
      (channel, listener) => ipcMain.handle(channel, listener),
      "restart-for-window-theme",
      async (event) => {
        if (!this.isTrustedIpcSender(event)) {
          throw new Error("Blocked IPC call from untrusted sender");
        }
        return this.restartForWindowTheme();
      },
    );

    this.subscribeNativeEvents();
  }

  subscribeNativeEvents(): void {
    if (this.subscribed) return;
    this.subscribed = true;

    this.nativeThemeRef.on("updated", this.handleNativeThemeUpdated);

    if (
      (this.platform === "win32" || this.platform === "linux")
      && typeof this.systemPreferencesRef.on === "function"
    ) {
      this.systemPreferencesRef.on("accent-color-changed", this.handleSystemThemeChanged);
    }

    if (
      this.platform === "darwin"
      && typeof this.systemPreferencesRef.subscribeNotification === "function"
    ) {
      try {
        this.appleColorSubscriptionId = this.systemPreferencesRef.subscribeNotification(
          "AppleColorPreferencesChangedNotification",
          this.handleSystemThemeChanged,
        );
      } catch {
        this.appleColorSubscriptionId = null;
      }
    }

    const externalThemeWatcher = this.getExternalThemeWatcher();
    if (externalThemeWatcher) {
      void externalThemeWatcher.start();
    }
  }

  dispose(): void {
    this.externalThemeWatcher?.dispose();
    this.externalThemeWatcher = null;

    if (!this.subscribed) return;
    this.subscribed = false;

    this.nativeThemeRef.off("updated", this.handleNativeThemeUpdated);

    if (
      (this.platform === "win32" || this.platform === "linux")
      && typeof this.systemPreferencesRef.off === "function"
    ) {
      this.systemPreferencesRef.off("accent-color-changed", this.handleSystemThemeChanged);
    }

    if (
      this.appleColorSubscriptionId !== null
      && typeof this.systemPreferencesRef.unsubscribeNotification === "function"
    ) {
      try {
        this.systemPreferencesRef.unsubscribeNotification(this.appleColorSubscriptionId);
      } catch {
        // Best-effort cleanup during shutdown.
      }
      this.appleColorSubscriptionId = null;
    }
  }

  private broadcastSnapshot(): void {
    const snapshot = this.getSnapshot();
    const serialized = JSON.stringify(snapshot);
    if (serialized === this.lastSerializedSnapshot) return;
    this.lastSerializedSnapshot = serialized;

    const win = this.getMainWindow();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed() || win.webContents.isCrashed()) {
      return;
    }
    if (this.isTrustedFrame && !this.isTrustedFrame(win)) {
      return;
    }
    win.webContents.send("system-theme-colors-changed", snapshot);
  }
}
