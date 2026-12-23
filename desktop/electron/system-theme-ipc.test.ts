import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const electronMock = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock("electron", () => ({
  app: { getPath: () => "" },
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => {
      electronMock.handlers.set(channel, listener);
    },
  },
  nativeTheme: {
    shouldUseDarkColors: true,
    themeSource: "system",
    on: vi.fn(),
    off: vi.fn(),
  },
  systemPreferences: {},
}));

import {
  normalizeAccentColor,
  normalizeMacOsSurfaceColor,
  parseWindowThemeUpdate,
  readPersistedWindowTheme,
  readSystemThemeSnapshot,
  SystemThemeService,
} from "./system-theme-ipc";
import type { SystemThemeSnapshot } from "./preload-api";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tungstn-system-theme-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  electronMock.handlers.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("system-theme-ipc normalization and validation", () => {
  it("normalizes 8-char RGBA hex from Electron getAccentColor and rejects invalid values", () => {
    expect(normalizeAccentColor("3584E4FF")).toBe("#3584e4");
    expect(normalizeAccentColor("aabbccdd")).toBe("#aabbcc");
    expect(normalizeAccentColor("")).toBeNull();
    expect(normalizeAccentColor("#3584e4")).toBeNull();
    expect(normalizeAccentColor("not-hex!")).toBeNull();
    expect(normalizeAccentColor(null)).toBeNull();
  });

  it("normalizes macOS NSColor #RRGGBBAA strings and composites translucent colors over a backdrop", () => {
    expect(normalizeMacOsSurfaceColor("#1E1E1EFF")).toBe("#1e1e1e");
    expect(normalizeMacOsSurfaceColor("#fafafa")).toBe("#fafafa");
    expect(normalizeMacOsSurfaceColor("#FFFFFF19", "#1e1e1e")).toBe("#343434");
    expect(normalizeMacOsSurfaceColor("#00000019", "#ececec")).toBe("#d5d5d5");
    expect(normalizeMacOsSurfaceColor("#FFFFFF19")).toBe("#ffffff19");
    expect(normalizeMacOsSurfaceColor("#FFFFFF00", "#1e1e1e")).toBeNull();
    expect(normalizeMacOsSurfaceColor("invalid")).toBeNull();
  });

  it("validates set-window-theme updates strictly as 6-char hex only", () => {
    expect(parseWindowThemeUpdate({ themeSource: "dark", backgroundColorHex: "#09090B" })).toEqual({
      themeSource: "dark",
      backgroundColorHex: "#09090b",
      transparentMaterial: false,
    });
    expect(
      parseWindowThemeUpdate({
        themeSource: "light",
        backgroundColorHex: "#FAFAFA",
        transparentMaterial: true,
      }),
    ).toEqual({
      themeSource: "light",
      backgroundColorHex: "#fafafa",
      transparentMaterial: true,
    });
    expect(
      parseWindowThemeUpdate({
        themeSource: "dark",
        backgroundColorHex: "#09090b",
        transparentMaterial: "yes" as unknown as boolean,
      }),
    ).toBeNull();
    expect(parseWindowThemeUpdate({ themeSource: "system", backgroundColorHex: "oklch(0.145 0 0)" })).toBeNull();
    expect(parseWindowThemeUpdate({ themeSource: "light", backgroundColorHex: "#ff09090b" })).toBeNull();
    expect(parseWindowThemeUpdate({ themeSource: "auto", backgroundColorHex: "#09090b" })).toBeNull();
  });
});

describe("readSystemThemeSnapshot platform rules", () => {
  it("guards missing getColor and empty getAccentColor on Linux", () => {
    const snapshot = readSystemThemeSnapshot({
      platform: "linux",
      nativeTheme: {
        shouldUseDarkColors: true,
        inForcedColorsMode: false,
        shouldUseHighContrastColors: false,
        prefersReducedTransparency: false,
      },
      systemPreferences: {
        getAccentColor: () => "",
        getColor: undefined,
      },
    });

    expect(snapshot).toEqual({
      platform: "linux",
      shouldUseDarkColors: true,
      inForcedColorsMode: false,
      shouldUseHighContrastColors: false,
      prefersReducedTransparency: false,
      accentColor: null,
      surfaces: null,
      supportsSystemColors: false,
      externalTheme: null,
      transparentMaterial: {
        supported: false,
        experimental: false,
        backend: "unsupported",
        requiresRestart: false,
        windowTransparent: false,
      },
    });
  });

  it("does not call getColor on Windows even when present", () => {
    const getColor = vi.fn(() => "#ffffffff");
    const snapshot = readSystemThemeSnapshot({
      platform: "win32",
      nativeTheme: {
        shouldUseDarkColors: true,
        inForcedColorsMode: true,
        shouldUseHighContrastColors: true,
        prefersReducedTransparency: false,
      },
      systemPreferences: {
        getAccentColor: () => "0078d7ff",
        getColor,
      },
    });

    expect(getColor).not.toHaveBeenCalled();
    expect(snapshot.accentColor).toBe("#0078d7");
    expect(snapshot.surfaces).toBeNull();
    expect(snapshot.supportsSystemColors).toBe(true);
    expect(snapshot.inForcedColorsMode).toBe(true);
    expect(snapshot.externalTheme).toBeNull();
  });

  it("forces externalTheme to null on non-Linux snapshots even if provided", () => {
    const validExternal = {
      status: "valid" as const,
      filePath: "C:\\Users\\Alice\\AppData\\Roaming\\Tungstn\\theme.json",
      theme: { version: 1 as const, colors: { primary: "#89b4fa" } },
    };

    for (const platform of ["win32", "darwin"] as const) {
      const snapshot = readSystemThemeSnapshot({
        platform,
        nativeTheme: { shouldUseDarkColors: true },
        systemPreferences: {},
        externalTheme: validExternal,
      });
      expect(snapshot.externalTheme).toBeNull();
    }
  });

  it("reads macOS NSColor surfaces on darwin", () => {
    const colors: Record<string, string> = {
      "window-background": "#1e1e1eff",
      "control-background": "#282828ff",
      "under-page-background": "#161616ff",
      separator: "#383838ff",
    };
    const snapshot = readSystemThemeSnapshot({
      platform: "darwin",
      nativeTheme: {
        shouldUseDarkColors: true,
        inForcedColorsMode: false,
        shouldUseHighContrastColors: false,
        prefersReducedTransparency: false,
      },
      systemPreferences: {
        getAccentColor: () => "0a84ffff",
        getColor: (key) => colors[key] ?? "",
      },
    });

    expect(snapshot.accentColor).toBe("#0a84ff");
    expect(snapshot.surfaces).toEqual({
      windowBackground: "#1e1e1e",
      controlBackground: "#282828",
      underPageBackground: "#161616",
      separator: "#383838",
    });
    expect(snapshot.supportsSystemColors).toBe(true);
  });

  it("composites translucent macOS NSColor separators over window-background in dark and light mode", () => {
    const darkColors: Record<string, string> = {
      "window-background": "#1E1E1EFF",
      "control-background": "#1E1E1EFF",
      "under-page-background": "#282828FF",
      separator: "#FFFFFF19",
    };
    const darkSnapshot = readSystemThemeSnapshot({
      platform: "darwin",
      nativeTheme: {
        shouldUseDarkColors: true,
        inForcedColorsMode: false,
        shouldUseHighContrastColors: false,
        prefersReducedTransparency: false,
      },
      systemPreferences: {
        getAccentColor: () => "007affff",
        getColor: (key) => darkColors[key] ?? "",
      },
    });
    expect(darkSnapshot.surfaces).toEqual({
      windowBackground: "#1e1e1e",
      controlBackground: "#1e1e1e",
      underPageBackground: "#282828",
      separator: "#343434",
    });

    const lightColors: Record<string, string> = {
      "window-background": "#ECECECFF",
      "control-background": "#FFFFFFFF",
      "under-page-background": "#E6E6E6FF",
      separator: "#00000019",
    };
    const lightSnapshot = readSystemThemeSnapshot({
      platform: "darwin",
      nativeTheme: {
        shouldUseDarkColors: false,
        inForcedColorsMode: false,
        shouldUseHighContrastColors: false,
        prefersReducedTransparency: false,
      },
      systemPreferences: {
        getAccentColor: () => "007affff",
        getColor: (key) => lightColors[key] ?? "",
      },
    });
    expect(lightSnapshot.surfaces).toEqual({
      windowBackground: "#ececec",
      controlBackground: "#ffffff",
      underPageBackground: "#e6e6e6",
      separator: "#d5d5d5",
    });

    const transparentSeparatorSnapshot = readSystemThemeSnapshot({
      platform: "darwin",
      nativeTheme: {
        shouldUseDarkColors: true,
        inForcedColorsMode: false,
        shouldUseHighContrastColors: false,
        prefersReducedTransparency: false,
      },
      systemPreferences: {
        getAccentColor: () => "007affff",
        getColor: (key) => (key === "separator" ? "#FFFFFF00" : (darkColors[key] ?? "")),
      },
    });
    expect(transparentSeparatorSnapshot.surfaces?.separator).toBeUndefined();
  });
});

describe("SystemThemeService lifecycle and persistence", () => {
  it("subscribes and unsubscribes macOS AppleColorPreferencesChangedNotification cleanly", () => {
    const dir = createTempDir();
    const nativeListeners = new Map<string, Set<() => void>>();
    const subscribeNotification = vi.fn(() => 42);
    const unsubscribeNotification = vi.fn();

    const service = new SystemThemeService({
      getMainWindow: () => null,
      isTrustedIpcSender: () => true,
      userDataDir: () => dir,
      platform: "darwin",
      nativeTheme: {
        shouldUseDarkColors: true,
        themeSource: "system",
        on: (event, listener) => {
          const set = nativeListeners.get(event) ?? new Set();
          set.add(listener);
          nativeListeners.set(event, set);
        },
        off: (event, listener) => {
          nativeListeners.get(event)?.delete(listener);
        },
      },
      systemPreferences: {
        getAccentColor: () => "0a84ffff",
        subscribeNotification,
        unsubscribeNotification,
      },
    });

    service.subscribeNativeEvents();
    expect(subscribeNotification).toHaveBeenCalledWith(
      "AppleColorPreferencesChangedNotification",
      expect.any(Function),
    );
    service.dispose();
    expect(unsubscribeNotification).toHaveBeenCalledWith(42);
  });

  it("applies setBackgroundColor, persists initial background, and rejects non-hex updates", () => {
    const dir = createTempDir();
    const setBackgroundColor = vi.fn();
    const fakeNativeTheme = {
      shouldUseDarkColors: false,
      themeSource: "system" as "system" | "light" | "dark",
      on: vi.fn(),
      off: vi.fn(),
    };

    const service = new SystemThemeService({
      getMainWindow: () => ({
        isDestroyed: () => false,
        setBackgroundColor,
      } as unknown as Electron.BrowserWindow),
      isTrustedIpcSender: () => true,
      userDataDir: () => dir,
      platform: "linux",
      nativeTheme: fakeNativeTheme,
      systemPreferences: { getAccentColor: () => "" },
    });

    expect(service.getInitialBackgroundColor()).toBe("#fafafa");
    expect(() => service.applyWindowThemeUpdate({ themeSource: "dark", backgroundColorHex: "oklch(0.1 0 0)" })).toThrow();

    service.applyWindowThemeUpdate({ themeSource: "dark", backgroundColorHex: "#080E16" });
    expect(setBackgroundColor).toHaveBeenCalledWith("#080e16");
    expect(fakeNativeTheme.themeSource).toBe("dark");
    expect(readPersistedWindowTheme(dir)).toEqual({
      themeSource: "dark",
      backgroundColorHex: "#080e16",
      transparentMaterial: false,
    });
    expect(service.getInitialBackgroundColor()).toBe("#080e16");
    service.dispose();
  });

  it("includes externalTheme in snapshots, pushes live changes, rejects untrusted IPC callers, and disposes watcher", async () => {
    const dir = createTempDir();
    const themeFilePath = path.join(dir, "tungstn", "theme.json");
    const pushed: SystemThemeSnapshot[] = [];
    let trusted = true;

    const fakeWindow = {
      isDestroyed: () => false,
      setBackgroundColor: vi.fn(),
      webContents: {
        isDestroyed: () => false,
        isCrashed: () => false,
        send: (channel: string, payload: SystemThemeSnapshot) => {
          if (channel === "system-theme-colors-changed") {
            pushed.push(payload);
          }
        },
      },
    } as unknown as Electron.BrowserWindow;

    const service = new SystemThemeService({
      getMainWindow: () => fakeWindow,
      isTrustedIpcSender: () => trusted,
      userDataDir: () => dir,
      platform: "linux",
      themeFilePath,
      externalThemeDebounceMs: 25,
      nativeTheme: {
        shouldUseDarkColors: true,
        themeSource: "system",
        on: vi.fn(),
        off: vi.fn(),
      },
      systemPreferences: { getAccentColor: () => "" },
    });

    try {
      service.registerIpc();
      const getHandler = electronMock.handlers.get("get-system-theme-colors");
      const reloadHandler = electronMock.handlers.get("reload-external-theme-file");
      const createHandler = electronMock.handlers.get("create-external-theme-template");
      expect(getHandler).toBeTypeOf("function");
      expect(reloadHandler).toBeTypeOf("function");
      expect(createHandler).toBeTypeOf("function");

      // Untrusted IPC senders must be rejected on external theme channels.
      trusted = false;
      await expect(reloadHandler!({})).rejects.toThrow("Blocked IPC call from untrusted sender");
      await expect(createHandler!({})).rejects.toThrow("Blocked IPC call from untrusted sender");
      trusted = true;

      const initialSnapshot = (await getHandler!({})) as SystemThemeSnapshot;
      expect(initialSnapshot.externalTheme).toEqual({
        status: "missing",
        filePath: themeFilePath,
      });

      // Creating starter file creates parent dir, attaches watcher, and broadcasts.
      const createdResult = (await createHandler!({}, {
        polarity: "dark",
        colors: { primary: "#89b4fa", background: "#11111b" },
      })) as { created: boolean; filePath: string; snapshot: SystemThemeSnapshot };
      expect(createdResult.created).toBe(true);
      expect(createdResult.filePath).toBe(themeFilePath);
      expect(createdResult.snapshot.externalTheme).toMatchObject({
        status: "valid",
        filePath: themeFilePath,
        theme: { version: 1, polarity: "dark", colors: { primary: "#89b4fa", background: "#11111b" } },
      });

      // Calling create again must not overwrite the existing file.
      const secondCreate = (await createHandler!({}, {
        polarity: "light",
        colors: { primary: "#ff0000" },
      })) as { created: boolean };
      expect(secondCreate.created).toBe(false);

      // Atomic rename triggers live push over system-theme-colors-changed.
      const tmpPath = `${themeFilePath}.tmp`;
      fs.writeFileSync(
        tmpPath,
        JSON.stringify({ version: 1, name: "Live Push", polarity: "light", colors: { primary: "#1e66f5" } }),
        "utf8",
      );
      fs.renameSync(tmpPath, themeFilePath);

      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        if (pushed.some((snap) => snap.externalTheme?.status === "valid" && snap.externalTheme.theme.name === "Live Push")) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(
        pushed.some((snap) => snap.externalTheme?.status === "valid" && snap.externalTheme.theme.name === "Live Push"),
      ).toBe(true);

      const reloadedSnapshot = (await reloadHandler!({})) as SystemThemeSnapshot;
      expect(reloadedSnapshot.externalTheme).toMatchObject({
        status: "valid",
        theme: { name: "Live Push", polarity: "light" },
      });
    } finally {
      service.dispose();
    }

    // After dispose, modifying theme.json must not broadcast further snapshots.
    const pushedCount = pushed.length;
    fs.writeFileSync(
      themeFilePath,
      JSON.stringify({ version: 1, name: "Post Dispose", colors: { primary: "#00ff00" } }),
      "utf8",
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(pushed.length).toBe(pushedCount);
  });

  it("disables external theme file watching, reloading, and template creation on Windows and macOS", async () => {
    for (const platform of ["win32", "darwin"] as const) {
      const dir = createTempDir();
      const themeFilePath = path.join(dir, "theme.json");
      fs.writeFileSync(
        themeFilePath,
        JSON.stringify({ version: 1, name: "Should Ignore", colors: { primary: "#89b4fa" } }),
        "utf8",
      );

      const service = new SystemThemeService({
        getMainWindow: () => null,
        isTrustedIpcSender: () => true,
        userDataDir: () => dir,
        platform,
        themeFilePath,
        nativeTheme: {
          shouldUseDarkColors: true,
          themeSource: "system",
          on: vi.fn(),
          off: vi.fn(),
        },
        systemPreferences: {},
      });

      try {
        service.registerIpc();
        const getHandler = electronMock.handlers.get("get-system-theme-colors");
        const reloadHandler = electronMock.handlers.get("reload-external-theme-file");
        const createHandler = electronMock.handlers.get("create-external-theme-template");

        expect(((await getHandler!({})) as SystemThemeSnapshot).externalTheme).toBeNull();
        expect(((await reloadHandler!({})) as SystemThemeSnapshot).externalTheme).toBeNull();
        await expect(createHandler!({}, { polarity: "dark" })).rejects.toThrow(
          "External theme file is only supported on Linux",
        );
      } finally {
        service.dispose();
        electronMock.handlers.clear();
      }
    }
  });

  it("parses legacy window-theme.json without transparentMaterial and persists transparentMaterial cleanly", () => {
    const dir = createTempDir();
    fs.writeFileSync(
      path.join(dir, "window-theme.json"),
      JSON.stringify({ themeSource: "dark", backgroundColorHex: "#111216" }),
      "utf8",
    );
    expect(readPersistedWindowTheme(dir)).toEqual({
      themeSource: "dark",
      backgroundColorHex: "#111216",
      transparentMaterial: false,
    });

    const service = new SystemThemeService({
      getMainWindow: () => ({
        isDestroyed: () => false,
        setBackgroundColor: vi.fn(),
      } as unknown as Electron.BrowserWindow),
      isTrustedIpcSender: () => true,
      userDataDir: () => dir,
      platform: "linux",
      isWaylandSession: true,
      nativeTheme: {
        shouldUseDarkColors: true,
        themeSource: "system",
        on: vi.fn(),
        off: vi.fn(),
      },
      systemPreferences: { getAccentColor: () => "" },
    });

    service.applyWindowThemeUpdate({
      themeSource: "dark",
      backgroundColorHex: "#111216",
      transparentMaterial: true,
    });
    expect(readPersistedWindowTheme(dir)).toEqual({
      themeSource: "dark",
      backgroundColorHex: "#111216",
      transparentMaterial: true,
    });
    service.dispose();
  });

  it("applies macOS vibrancy dynamically and drops back to opaque live when prefersReducedTransparency toggles", () => {
    const dir = createTempDir();
    const calls: string[] = [];
    const nativeListeners = new Set<() => void>();
    const fakeNativeTheme = {
      shouldUseDarkColors: true,
      prefersReducedTransparency: false,
      inForcedColorsMode: false,
      themeSource: "system" as "system" | "light" | "dark",
      on: (_event: "updated", listener: () => void) => {
        nativeListeners.add(listener);
      },
      off: (_event: "updated", listener: () => void) => {
        nativeListeners.delete(listener);
      },
    };
    const fakeWindow = {
      isDestroyed: () => false,
      setBackgroundColor: (color: string) => calls.push(`bg:${color}`),
      setVibrancy: (type: string | null) => calls.push(`vibrancy:${String(type)}`),
      webContents: {
        isDestroyed: () => false,
        isCrashed: () => false,
        send: vi.fn(),
      },
    } as unknown as Electron.BrowserWindow;

    const service = new SystemThemeService({
      getMainWindow: () => fakeWindow,
      isTrustedIpcSender: () => true,
      userDataDir: () => dir,
      platform: "darwin",
      nativeTheme: fakeNativeTheme,
      systemPreferences: { getAccentColor: () => "0a84ffff" },
    });
    service.subscribeNativeEvents();

    service.applyWindowThemeUpdate({
      themeSource: "dark",
      backgroundColorHex: "#09090b",
      transparentMaterial: true,
    });
    expect(calls).toEqual(["bg:#00000000", "vibrancy:sidebar"]);
    expect(service.getInitialWindowAppearance()).toEqual({
      backgroundColor: "#00000000",
      vibrancy: "sidebar",
      visualEffectState: "followWindow",
    });

    calls.length = 0;
    fakeNativeTheme.prefersReducedTransparency = true;
    for (const listener of nativeListeners) listener();
    expect(calls).toEqual(["vibrancy:null", "bg:#09090b"]);
    expect(service.getInitialWindowAppearance()).toEqual({
      backgroundColor: "#09090b",
    });

    calls.length = 0;
    fakeNativeTheme.prefersReducedTransparency = false;
    for (const listener of nativeListeners) listener();
    expect(calls).toEqual(["bg:#00000000", "vibrancy:sidebar"]);

    calls.length = 0;
    service.applyWindowThemeUpdate({
      themeSource: "dark",
      backgroundColorHex: "#09090b",
      transparentMaterial: false,
    });
    expect(calls).toEqual(["vibrancy:null", "bg:#09090b"]);
    service.dispose();
  });

  it("applies Windows 11 Acrylic dynamically and respects Forced Colors live fallback", () => {
    const dir = createTempDir();
    const calls: string[] = [];
    const nativeListeners = new Set<() => void>();
    const fakeNativeTheme = {
      shouldUseDarkColors: true,
      prefersReducedTransparency: false,
      inForcedColorsMode: false,
      themeSource: "system" as "system" | "light" | "dark",
      on: (_event: "updated", listener: () => void) => {
        nativeListeners.add(listener);
      },
      off: (_event: "updated", listener: () => void) => {
        nativeListeners.delete(listener);
      },
    };
    const fakeWindow = {
      isDestroyed: () => false,
      setBackgroundColor: (color: string) => calls.push(`bg:${color}`),
      setBackgroundMaterial: (material: string) => calls.push(`material:${material}`),
      webContents: {
        isDestroyed: () => false,
        isCrashed: () => false,
        send: vi.fn(),
      },
    } as unknown as Electron.BrowserWindow;

    const service = new SystemThemeService({
      getMainWindow: () => fakeWindow,
      isTrustedIpcSender: () => true,
      userDataDir: () => dir,
      platform: "win32",
      osRelease: "10.0.22621",
      nativeTheme: fakeNativeTheme,
      systemPreferences: { getAccentColor: () => "0078d7ff" },
    });
    service.subscribeNativeEvents();

    service.applyWindowThemeUpdate({
      themeSource: "dark",
      backgroundColorHex: "#101216",
      transparentMaterial: true,
    });
    expect(calls).toEqual(["bg:#00000000", "material:acrylic"]);

    calls.length = 0;
    fakeNativeTheme.inForcedColorsMode = true;
    for (const listener of nativeListeners) listener();
    expect(calls).toEqual(["material:none", "bg:#101216"]);

    service.dispose();
  });

  it("keeps Linux Wayland live window backing immutable until restart and guards restart-for-window-theme IPC", async () => {
    const dir = createTempDir();
    const setBackgroundColor = vi.fn();
    let activeTransfers = false;
    let trusted = true;
    let relaunchResult = true;
    const requestRelaunch = vi.fn(async () => relaunchResult);

    const service = new SystemThemeService({
      getMainWindow: () => ({
        isDestroyed: () => false,
        setBackgroundColor,
      } as unknown as Electron.BrowserWindow),
      isTrustedIpcSender: () => trusted,
      userDataDir: () => dir,
      platform: "linux",
      isWaylandSession: true,
      isForcedX11: false,
      isDev: false,
      hasActiveTransfers: () => activeTransfers,
      requestRelaunch,
      nativeTheme: {
        shouldUseDarkColors: true,
        themeSource: "system",
        on: vi.fn(),
        off: vi.fn(),
      },
      systemPreferences: { getAccentColor: () => "" },
    });

    // Initially opaque on Linux Wayland.
    expect(service.getInitialWindowAppearance()).toEqual({ backgroundColor: "#09090b" });
    expect(service.getSnapshot().transparentMaterial).toEqual({
      supported: true,
      experimental: true,
      backend: "linux-wayland-alpha",
      requiresRestart: true,
      windowTransparent: false,
    });

    // Enabling persists transparentMaterial=true without switching live window to #00000000.
    const afterEnable = service.applyWindowThemeUpdate({
      themeSource: "dark",
      backgroundColorHex: "#09090b",
      transparentMaterial: true,
    });
    expect(setBackgroundColor).toHaveBeenCalledWith("#09090b");
    expect(afterEnable.transparentMaterial.windowTransparent).toBe(false);

    // Next startup constructs transparent frameless window and sets windowTransparent=true.
    expect(service.getInitialWindowAppearance()).toEqual({
      backgroundColor: "#00000000",
      transparent: true,
      frame: false,
      hasShadow: false,
    });
    expect(service.getSnapshot().transparentMaterial.windowTransparent).toBe(true);

    // While windowTransparent=true, updates must not overwrite the live window backing color.
    setBackgroundColor.mockClear();
    service.applyWindowThemeUpdate({
      themeSource: "light",
      backgroundColorHex: "#fafafa",
      transparentMaterial: false,
    });
    expect(setBackgroundColor).not.toHaveBeenCalled();

    service.registerIpc();
    const restartHandler = electronMock.handlers.get("restart-for-window-theme");
    expect(restartHandler).toBeTypeOf("function");

    trusted = false;
    await expect(restartHandler!({})).rejects.toThrow("Blocked IPC call from untrusted sender");
    trusted = true;

    activeTransfers = true;
    await expect(restartHandler!({})).resolves.toEqual({
      started: false,
      reason: "active-transfers",
    });
    expect(requestRelaunch).not.toHaveBeenCalled();

    activeTransfers = false;
    relaunchResult = false;
    await expect(restartHandler!({})).resolves.toEqual({ started: false });
    expect(requestRelaunch).toHaveBeenCalledTimes(1);

    relaunchResult = true;
    await expect(restartHandler!({})).resolves.toEqual({ started: true });
    expect(requestRelaunch).toHaveBeenCalledTimes(2);

    service.dispose();

    const devService = new SystemThemeService({
      getMainWindow: () => null,
      isTrustedIpcSender: () => true,
      userDataDir: () => dir,
      platform: "linux",
      isWaylandSession: true,
      isDev: true,
      requestRelaunch,
      nativeTheme: {
        shouldUseDarkColors: true,
        themeSource: "system",
        on: vi.fn(),
        off: vi.fn(),
      },
      systemPreferences: { getAccentColor: () => "" },
    });
    await expect(devService.restartForWindowTheme()).resolves.toEqual({
      started: false,
      reason: "dev-mode",
    });
    devService.dispose();
  });
});
