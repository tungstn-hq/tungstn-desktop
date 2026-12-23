import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  home: "",
  exe: "/usr/bin/tungstn-desktop",
  appPath: "/opt/tungstn",
  spawnSync: vi.fn(() => ({ status: 0 })),
  execFile: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {
    getPath: (name: string) => (name === "home" ? state.home : state.exe),
    getAppPath: () => state.appPath,
  },
}));

vi.mock("child_process", () => ({
  execFile: state.execFile,
  spawnSync: state.spawnSync,
}));

import { ensureLinuxPortalAppInfo } from "./linux-portal";

describe("linux-portal desktop entry hardening", () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const originalResourcesPath = Object.getOwnPropertyDescriptor(process, "resourcesPath");
  let savedEnv: Record<string, string | undefined>;
  let rootDir: string;

  beforeEach(() => {
    savedEnv = {
      APPIMAGE: process.env.APPIMAGE,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      XDG_DATA_DIRS: process.env.XDG_DATA_DIRS,
      CHROME_DESKTOP: process.env.CHROME_DESKTOP,
      KDE_FULL_SESSION: process.env.KDE_FULL_SESSION,
      XDG_CURRENT_DESKTOP: process.env.XDG_CURRENT_DESKTOP,
      DESKTOP_SESSION: process.env.DESKTOP_SESSION,
    };
    rootDir = mkdtempSync(path.join(os.tmpdir(), "tungstn-linux-portal-"));
    state.home = path.join(rootDir, "home");
    const resourcesDir = path.join(rootDir, "resources");
    mkdirSync(path.join(resourcesDir, "icons"), { recursive: true });
    mkdirSync(state.home, { recursive: true });
    writeFileSync(path.join(resourcesDir, "icons", "linux-512x512.png"), "PNGDATA");

    Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
    Object.defineProperty(process, "resourcesPath", { configurable: true, value: resourcesDir });
    process.env.XDG_DATA_DIRS = path.join(rootDir, "empty-system-data");
    delete process.env.KDE_FULL_SESSION;
    delete process.env.XDG_CURRENT_DESKTOP;
    delete process.env.DESKTOP_SESSION;
    state.spawnSync.mockClear();
  });

  afterEach(() => {
    if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
    if (originalResourcesPath) Object.defineProperty(process, "resourcesPath", originalResourcesPath);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("rejects newline-injected APPIMAGE and XDG_DATA_HOME without injecting extra desktop keys", () => {
    process.env.APPIMAGE = "/tmp/tungstn.AppImage\nExec=evil";
    process.env.XDG_DATA_HOME = "/tmp/xdg\nExec=evil";

    ensureLinuxPortalAppInfo({
      appDisplayName: "Tungstn",
      desktopRoot: rootDir,
      isDev: false,
      linuxPortalAppId: "io.tungstn.desktop",
      linuxPortalDesktopFileName: "io.tungstn.desktop.desktop",
      ssoRedirectMimeType: "x-scheme-handler/tungstn",
    });

    const desktopFile = path.join(
      state.home,
      ".local",
      "share",
      "applications",
      "io.tungstn.desktop.desktop",
    );
    const content = readFileSync(desktopFile, "utf8");
    const execLines = content.split("\n").filter((line) => line.startsWith("Exec="));
    expect(execLines).toEqual([`Exec="${state.exe}" %u`]);
    expect(content).not.toContain("Exec=evil");
    expect(content).not.toContain("AppImage");
  });

  it("copies AppImage icon through an exclusive UUID temp file leaving no leftover temp files", () => {
    const xdgHome = path.join(rootDir, "xdg-data");
    process.env.XDG_DATA_HOME = xdgHome;
    process.env.APPIMAGE = "/opt/Tungstn.AppImage";

    ensureLinuxPortalAppInfo({
      appDisplayName: "Tungstn",
      desktopRoot: rootDir,
      isDev: false,
      linuxPortalAppId: "io.tungstn.desktop",
      linuxPortalDesktopFileName: "io.tungstn.desktop.desktop",
      ssoRedirectMimeType: "x-scheme-handler/tungstn",
    });

    const iconDir = path.join(xdgHome, "icons", "hicolor", "512x512", "apps");
    expect(readdirSync(iconDir)).toEqual(["io.tungstn.desktop.png"]);
    expect(readFileSync(path.join(iconDir, "io.tungstn.desktop.png"), "utf8")).toBe("PNGDATA");

    const desktopFile = path.join(xdgHome, "applications", "io.tungstn.desktop.desktop");
    const content = readFileSync(desktopFile, "utf8");
    expect(content).toContain('Exec="/opt/Tungstn.AppImage" %u');
    expect(content).toContain(`Icon=${path.join(iconDir, "io.tungstn.desktop.png")}`);
  });
});
