import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InstalledRelease } from "./desktop-update-installation";

const ports = vi.hoisted(() => ({
  current: "1.0.0",
  directory: "",
  releaseOverride: null as Partial<InstalledRelease> | null,
  check: vi.fn(),
  download: vi.fn(),
  feed: vi.fn(),
  quit: vi.fn(),
  squirrelCheck: vi.fn(),
  squirrelQuitAndInstall: vi.fn(),
  execFile: vi.fn(),
  stageMacAppBundle: vi.fn(),
  launchMacAppSwapOnExit: vi.fn(),
  removeMacStagingDir: vi.fn(),
  instances: [] as { kind: string; autoInstallOnAppQuit: boolean; autoDownload: boolean; verifyUpdateCodeSignature?: unknown }[],
}));
vi.mock("electron", () => ({
  app: { getVersion: () => ports.current, getPath: () => ports.directory, quit: ports.quit, relaunch: vi.fn() },
  autoUpdater: {
    once: (event: string, listener: () => void) => {
      if (event === "update-downloaded") {
        ports.squirrelCheck.mockImplementationOnce(() => listener());
      }
    },
    removeListener: vi.fn(),
    checkForUpdates: ports.squirrelCheck,
    quitAndInstall: ports.squirrelQuitAndInstall,
  },
  shell: {},
}));
vi.mock("node:child_process", () => ({
  execFile: (
    file: string,
    args: string[],
    options: unknown,
    callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void,
  ) => {
    try {
      ports.execFile(file, args, options);
      callback(null, { stdout: "", stderr: "" });
    } catch (error) {
      callback(error as Error);
    }
  },
  spawn: vi.fn(),
}));
vi.mock("./desktop-update-installation", () => ({
  installedUpdateTarget: async () => ({
    release: {
      platform: "linux",
      arch: "x64",
      location: path.join(ports.directory, "Tungstn.AppImage"),
      repository: "owner/dist",
      releasePublicKey: "key",
      signingMode: "ed25519",
      quitInstall: true,
      ...ports.releaseOverride,
    },
  }),
}));
vi.mock("./macos-app-install", async () => {
  const { EventEmitter } = await import("node:events");
  class MockMacEd25519Updater extends EventEmitter {
    kind = "MacEd25519Updater";
    autoInstallOnAppQuit = true;
    autoDownload = true;
    checkForUpdates = ports.check;
    downloadUpdate = ports.download;
    setFeedURL = ports.feed;
    constructor() { super(); ports.instances.push(this); }
  }
  return {
    MacEd25519Updater: MockMacEd25519Updater,
    stageMacAppBundle: ports.stageMacAppBundle,
    launchMacAppSwapOnExit: ports.launchMacAppSwapOnExit,
    removeMacStagingDir: ports.removeMacStagingDir,
  };
});
vi.mock("electron-updater", async () => {
  const { EventEmitter } = await import("node:events");
  class Updater extends EventEmitter {
    kind: string;
    autoInstallOnAppQuit = true;
    autoDownload = true;
    checkForUpdates = ports.check;
    downloadUpdate = ports.download;
    setFeedURL = ports.feed;
    verifyUpdateCodeSignature?: (publishers: string[], file: string) => Promise<string | null>;
    constructor(kind = "Updater") { super(); this.kind = kind; ports.instances.push(this); }
  }
  class AppImageUpdater extends Updater { constructor() { super("AppImageUpdater"); } }
  class MacUpdater extends Updater { constructor() { super("MacUpdater"); } }
  class NsisUpdater extends Updater { constructor() { super("NsisUpdater"); } }
  return { AppImageUpdater, MacUpdater, NsisUpdater, Provider: class {} };
});

import { compareVersions, stableVersion } from "../shared/desktop-release.cjs";
import { DesktopUpdates } from "./desktop-updates";
import type { DesktopUpdateStatus } from "./desktop-update-types";
const bytes = Buffer.from("an entire app");
const fileInfo = { size: bytes.length, url: "Tungstn-1.0.1-linux-x86_64.AppImage", sha512: createHash("sha512").update(bytes).digest("base64") };
const available = { isUpdateAvailable: true, updateInfo: { version: "1.0.1", files: [fileInfo] } };
const originalResourcesPath = Object.getOwnPropertyDescriptor(process, "resourcesPath");
beforeEach(() => {
  ports.directory = mkdtempSync(path.join(os.tmpdir(), "desktop-updates-test-"));
  Object.defineProperty(process, "resourcesPath", { value: ports.directory, configurable: true });
  ports.releaseOverride = null;
  ports.instances.length = 0;
  vi.clearAllMocks();
});
afterEach(() => {
  if (originalResourcesPath) {
    Object.defineProperty(process, "resourcesPath", originalResourcesPath);
  }
  rmSync(ports.directory, { recursive: true, force: true });
  vi.useRealTimers();
});

it("coalesces checks and revalidates a cached file immediately before handoff", async () => {
  const states: DesktopUpdateStatus[] = [];
  const service = new DesktopUpdates(value => states.push(value));
  const cached = path.join(ports.directory, "cached");
  writeFileSync(cached, bytes);
  writeFileSync(path.join(ports.directory, "Tungstn.AppImage"), "previous");
  ports.check.mockResolvedValue(available);
  ports.download.mockResolvedValue([cached]);
  await Promise.all([service.check(), service.check(true)]);
  expect(ports.check).toHaveBeenCalledOnce();
  expect(ports.instances[0]).toMatchObject({ autoInstallOnAppQuit: false, autoDownload: false });
  expect(states.map(state => state.phase)).toEqual(["checking", "downloading", "ready"]);
  expect(service.canInstallOnQuit).toBe(true);
  writeFileSync(cached, "damaged after download");
  await expect(service.handoff(false, () => {})).rejects.toThrow();
  expect(service.status).toMatchObject({ phase: "error", problem: "install" });
  expect(service.canInstallOnQuit).toBe(false);
  writeFileSync(cached, bytes);
  await service.check(true);
  expect(service.status.phase).toBe("ready");
});

it("recovers after an offline launch or interrupted download and rejects a stale version", async () => {
  const service = new DesktopUpdates(() => {});
  ports.check.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(available)
    .mockResolvedValueOnce({ ...available, updateInfo: { ...available.updateInfo, version: "0.9.9" } });
  ports.download.mockRejectedValueOnce(new Error("interrupted"));
  await service.check();
  expect(service.status.phase).toBe("error");
  await service.check(true);
  expect(service.status.phase).toBe("error");
  await service.check(true);
  expect(service.status.phase).toBe("current");
  expect(ports.download).toHaveBeenCalledOnce();
});

it("keeps the installation usable and allows a retry after the handoff journal cannot be written", async () => {
  const service = new DesktopUpdates(() => {});
  const cached = path.join(ports.directory, "cached");
  const installed = path.join(ports.directory, "Tungstn.AppImage");
  writeFileSync(cached, bytes);
  writeFileSync(installed, "previous");
  ports.check.mockResolvedValue(available);
  ports.download.mockResolvedValue([cached]);
  await service.check();
  const journalPath = path.join(ports.directory, "desktop-update-attempt.json");
  rmSync(journalPath, { force: true });
  mkdirSync(journalPath);
  await expect(service.handoff(false, () => {})).rejects.toThrow();
  expect(readFileSync(installed, "utf8")).toBe("previous");
  expect(service.status).toMatchObject({ phase: "error", problem: "install" });
  rmSync(journalPath, { recursive: true });
  await service.check(true);
  expect(service.status.phase).toBe("ready");
});

it("keeps automatic as the default and applies a mode change to an already verified update", async () => {
  const service = new DesktopUpdates(() => {});
  const cached = path.join(ports.directory, "cached");
  writeFileSync(cached, bytes);
  ports.check.mockResolvedValue(available);
  ports.download.mockResolvedValue([cached]);
  await service.check();
  expect(service.status.mode).toBe("automatic");
  expect(service.canInstallOnQuit).toBe(true);
  for (const mode of ["download-only", "manual"] as const) {
    await service.setMode(mode);
    expect(service.canInstallOnQuit).toBe(false);
    await expect(service.handoff(false, () => {})).rejects.toThrow("explicit restart");
    expect(service.status).toMatchObject({ mode, phase: "ready" });
    const reopened = new DesktopUpdates(() => {});
    await reopened.initialize();
    expect(reopened.status.mode).toBe(mode);
  }
  await expect(service.handoff(true, () => { throw new Error("foreground handoff"); })).rejects.toThrow("foreground handoff");
});

it("skips launch, scheduled and reconnect checks in manual mode while supporting manual downloads", async () => {
  const first = new DesktopUpdates(() => {});
  await first.setMode("manual");
  const cached = path.join(ports.directory, "cached");
  writeFileSync(cached, bytes);
  ports.check.mockResolvedValue(available);
  ports.download.mockResolvedValue([cached]);
  const service = new DesktopUpdates(() => {});
  vi.useFakeTimers();
  service.start();
  await service.initialize();
  service.wake();
  await vi.advanceTimersByTimeAsync(8 * 60 * 60 * 1000);
  await service.check();
  expect(ports.check).not.toHaveBeenCalled();
  await service.check(true);
  expect(ports.download).toHaveBeenCalledOnce();
  expect(service.status).toMatchObject({ mode: "manual", phase: "ready" });
  expect(service.canInstallOnQuit).toBe(false);
  service.stop();
});

it("resumes background downloads in download-only mode and retains a ready package on quit", async () => {
  const service = new DesktopUpdates(() => {});
  await service.setMode("manual");
  const cached = path.join(ports.directory, "cached");
  writeFileSync(cached, bytes);
  ports.check.mockResolvedValue(available);
  ports.download.mockResolvedValue([cached]);
  service.start();
  await service.setMode("download-only");
  await vi.waitFor(() => expect(service.status.phase).toBe("ready"));
  expect(ports.check).toHaveBeenCalledOnce();
  expect(ports.download).toHaveBeenCalledOnce();
  expect(service.canInstallOnQuit).toBe(false);
  await service.setMode("automatic");
  expect(service.canInstallOnQuit).toBe(true);
  await service.setMode("download-only");
  expect(service.canInstallOnQuit).toBe(false);
  expect(ports.check).toHaveBeenCalledOnce();
  service.stop();
});

it("discards a background check disabled before its manifest arrives, then runs a requested manual check", async () => {
  const service = new DesktopUpdates(() => {});
  let finishCheck!: (value: typeof available) => void;
  ports.check.mockImplementationOnce(() => new Promise(resolve => { finishCheck = resolve; }))
    .mockResolvedValueOnce({ isUpdateAvailable: false });
  const first = service.check();
  await vi.waitFor(() => expect(ports.check).toHaveBeenCalledOnce());
  await service.setMode("manual");
  const explicit = service.check(true);
  finishCheck(available);
  await Promise.all([first, explicit]);
  expect(ports.check).toHaveBeenCalledTimes(2);
  expect(ports.download).not.toHaveBeenCalled();
  expect(service.status).toEqual({ phase: "current", mode: "manual" });
});

it("cancels an automatic download quietly, including a late cached completion", async () => {
  const service = new DesktopUpdates(() => {});
  const cancellationToken = { cancel: vi.fn() };
  ports.check.mockResolvedValue({ ...available, cancellationToken });
  let finishDownload!: (files: string[]) => void;
  ports.download.mockImplementationOnce(() => new Promise(resolve => { finishDownload = resolve; }));
  const pending = service.check();
  await vi.waitFor(() => expect(ports.download).toHaveBeenCalledWith(cancellationToken));
  await service.setMode("manual");
  expect(cancellationToken.cancel).toHaveBeenCalledOnce();
  finishDownload([path.join(ports.directory, "cached")]);
  await pending;
  expect(service.status).toEqual({ mode: "manual", phase: "idle" });
  const attempt = JSON.parse(readFileSync(path.join(ports.directory, "desktop-update-attempt.json"), "utf8"));
  expect(attempt.failures).toBe(0);
});

it("lets an explicit download finish when automatic updates are disabled", async () => {
  const service = new DesktopUpdates(() => {});
  const cached = path.join(ports.directory, "cached");
  writeFileSync(cached, bytes);
  const cancellationToken = { cancel: vi.fn() };
  ports.check.mockResolvedValue({ ...available, cancellationToken });
  let finishDownload!: (files: string[]) => void;
  ports.download.mockImplementationOnce(() => new Promise(resolve => { finishDownload = resolve; }));
  const background = service.check();
  await vi.waitFor(() => expect(ports.download).toHaveBeenCalledOnce());
  const manual = service.check(true);
  await service.setMode("manual");
  expect(cancellationToken.cancel).not.toHaveBeenCalled();
  finishDownload([cached]);
  await Promise.all([background, manual]);
  expect(service.status).toMatchObject({ mode: "manual", phase: "ready" });
  expect(service.canInstallOnQuit).toBe(false);
});

it("keeps background checks off for an unreadable preference and changes policy only after a successful save", async () => {
  const file = path.join(ports.directory, "desktop-update-mode.json");
  writeFileSync(file, "broken JSON");
  const service = new DesktopUpdates(() => {});
  await service.check();
  expect(service.status.mode).toBe("manual");
  expect(ports.check).not.toHaveBeenCalled();
  rmSync(file, { force: true });
  mkdirSync(file);
  await expect(service.setMode("automatic")).rejects.toThrow();
  expect(service.status.mode).toBe("manual");
  rmSync(file, { recursive: true });
  await service.setMode("automatic");
  expect(JSON.parse(readFileSync(file, "utf8")).mode).toBe("automatic");
});

it("accepts unpadded CalVer release versions and rejects zero-padded or malformed strings", () => {
  for (const valid of ["2026.1.0", "2026.11.2", "2026.12.0", "2027.1.0"]) {
    expect(stableVersion(valid)).toBe(true);
  }
  for (const invalid of ["2026.01.0", "2026.1.01", "02026.1.0", "2026.1", "v2026.1.0", "2026.1.0-beta.1", ""]) {
    expect(stableVersion(invalid)).toBe(false);
    expect(() => compareVersions(invalid, "2026.1.0")).toThrow("Expected stable versions");
    expect(() => compareVersions("2026.1.0", invalid)).toThrow("Expected stable versions");
  }
});

it("orders CalVer release versions numerically", () => {
  const ordered = ["2026.1.0", "2026.10.0", "2026.11.0", "2026.11.1", "2026.12.0", "2027.1.0"];
  for (let i = 0; i < ordered.length; i += 1) {
    expect(compareVersions(ordered[i], ordered[i])).toBe(0);
    for (let j = i + 1; j < ordered.length; j += 1) {
      expect(compareVersions(ordered[i], ordered[j])).toBeLessThan(0);
      expect(compareVersions(ordered[j], ordered[i])).toBeGreaterThan(0);
    }
  }
});

it("uses MacEd25519Updater and atomic bundle swapper for macOS adhoc mode without touching Squirrel", async () => {
  const appPath = path.join(ports.directory, "Tungstn Desktop.app");
  ports.releaseOverride = {
    platform: "darwin",
    arch: "arm64",
    signingMode: "adhoc",
    location: appPath,
    quitInstall: true,
  };
  const cachedZip = path.join(ports.directory, "Tungstn-1.0.1-mac-arm64.zip");
  writeFileSync(cachedZip, bytes);
  ports.check.mockResolvedValue({
    isUpdateAvailable: true,
    updateInfo: { version: "1.0.1", files: [{ ...fileInfo, url: "Tungstn-1.0.1-mac-arm64.zip" }] },
  });
  ports.download.mockResolvedValue([cachedZip]);
  const stagingDir = path.join(ports.directory, ".tungstn-update-1");
  const stagedApp = path.join(stagingDir, "Tungstn Desktop.app");
  ports.stageMacAppBundle.mockResolvedValue({ stagingDir, stagedApp });
  ports.launchMacAppSwapOnExit.mockResolvedValue(undefined);

  const service = new DesktopUpdates(() => {});
  await service.check(true);
  expect(ports.instances[0].kind).toBe("MacEd25519Updater");
  expect(service.status.phase).toBe("ready");

  const finish = await service.handoff(true, () => {});
  expect(ports.stageMacAppBundle).toHaveBeenCalledOnce();
  expect(ports.launchMacAppSwapOnExit).toHaveBeenCalledWith({
    pid: process.pid,
    installedApp: appPath,
    stagedApp,
    stagingDir,
    restart: true,
  });
  expect(ports.squirrelCheck).not.toHaveBeenCalled();
  expect(ports.squirrelQuitAndInstall).not.toHaveBeenCalled();
  finish();
  expect(ports.quit).toHaveBeenCalledOnce();
});

it("cleans up macOS adhoc staging via removeMacStagingDir and logs sanitized error on swap launch failure", async () => {
  const appPath = path.join(ports.directory, "Tungstn Desktop.app");
  ports.releaseOverride = {
    platform: "darwin",
    arch: "arm64",
    signingMode: "adhoc",
    location: appPath,
    quitInstall: true,
  };
  const cachedZip = path.join(ports.directory, "Tungstn-1.0.1-mac-arm64.zip");
  writeFileSync(cachedZip, bytes);
  ports.check.mockResolvedValue({
    isUpdateAvailable: true,
    updateInfo: { version: "1.0.1", files: [{ ...fileInfo, url: "Tungstn-1.0.1-mac-arm64.zip" }] },
  });
  ports.download.mockResolvedValue([cachedZip]);
  const stagingDir = path.join(ports.directory, ".tungstn-update-swap-fail");
  const stagedApp = path.join(stagingDir, "Tungstn Desktop.app");
  ports.stageMacAppBundle.mockResolvedValue({ stagingDir, stagedApp });
  ports.launchMacAppSwapOnExit.mockRejectedValueOnce(
    new Error("Failed to launch swap helper for '/Users/alice/Applications/Tungstn Desktop.app'"),
  );
  ports.removeMacStagingDir.mockResolvedValueOnce(undefined);

  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const service = new DesktopUpdates(() => {});
    await service.check(true);
    await expect(service.handoff(true, () => {})).rejects.toThrow("Failed to launch swap helper");
    expect(ports.removeMacStagingDir).toHaveBeenCalledWith(stagingDir);
    expect(service.status).toMatchObject({ phase: "error", version: "1.0.1", problem: "install" });
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledOnce();
    const errorLog = String(errorSpy.mock.calls[0]?.[0] ?? "");
    expect(errorLog).toContain("[desktop-updates] Update handoff failed");
    expect(errorLog).toContain("platform=darwin; mode=adhoc; version=1.0.1");
    expect(errorLog).not.toContain("/Users/alice");
  } finally {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  }
});

it("preserves the original launchMacAppSwapOnExit error if macOS staging cleanup fails", async () => {
  const appPath = path.join(ports.directory, "Tungstn Desktop.app");
  ports.releaseOverride = {
    platform: "darwin",
    arch: "arm64",
    signingMode: "adhoc",
    location: appPath,
    quitInstall: true,
  };
  const cachedZip = path.join(ports.directory, "Tungstn-1.0.1-mac-arm64.zip");
  writeFileSync(cachedZip, bytes);
  ports.check.mockResolvedValue({
    isUpdateAvailable: true,
    updateInfo: { version: "1.0.1", files: [{ ...fileInfo, url: "Tungstn-1.0.1-mac-arm64.zip" }] },
  });
  ports.download.mockResolvedValue([cachedZip]);
  const stagingDir = path.join(ports.directory, ".tungstn-update-cleanup-fail");
  const stagedApp = path.join(stagingDir, "Tungstn Desktop.app");
  ports.stageMacAppBundle.mockResolvedValue({ stagingDir, stagedApp });
  ports.launchMacAppSwapOnExit.mockRejectedValueOnce(new Error("spawn /bin/sh EACCES"));
  ports.removeMacStagingDir.mockRejectedValueOnce(
    Object.assign(
      new Error("ENOTEMPTY: directory not empty, rmdir '/Users/alice/Applications/.tungstn-update-cleanup-fail'"),
      { code: "ENOTEMPTY", syscall: "rmdir" },
    ),
  );

  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const service = new DesktopUpdates(() => {});
    await service.check(true);
    await expect(service.handoff(true, () => {})).rejects.toThrow("spawn /bin/sh EACCES");
    expect(ports.removeMacStagingDir).toHaveBeenCalledWith(stagingDir);
    expect(service.status).toMatchObject({ phase: "error", version: "1.0.1", problem: "install" });
    expect(warnSpy).toHaveBeenCalledOnce();
    const warnLog = String(warnSpy.mock.calls[0]?.[0] ?? "");
    expect(warnLog).toContain("Failed to clean up macOS update staging directory");
    expect(warnLog).toContain("ENOTEMPTY (rmdir)");
    expect(warnLog).not.toContain("/Users/alice");
    expect(errorSpy).toHaveBeenCalledOnce();
    expect(String(errorSpy.mock.calls[0]?.[0] ?? "")).toContain("[desktop-updates] Update handoff failed");
  } finally {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  }
});

it("preserves MacUpdater and Squirrel.Mac handoff for macOS developer-id mode", async () => {
  ports.releaseOverride = {
    platform: "darwin",
    arch: "arm64",
    signingMode: "developer-id",
    location: path.join(ports.directory, "Tungstn Desktop.app"),
    quitInstall: true,
  };
  const cachedZip = path.join(ports.directory, "Tungstn-1.0.1-mac-arm64.zip");
  writeFileSync(cachedZip, bytes);
  ports.check.mockResolvedValue({
    isUpdateAvailable: true,
    updateInfo: { version: "1.0.1", files: [{ ...fileInfo, url: "Tungstn-1.0.1-mac-arm64.zip" }] },
  });
  ports.download.mockResolvedValue([cachedZip]);

  const service = new DesktopUpdates(() => {});
  await service.check(true);
  expect(ports.instances[0].kind).toBe("MacUpdater");
  const finish = await service.handoff(true, () => {});
  expect(ports.squirrelCheck).toHaveBeenCalledOnce();
  expect(ports.stageMacAppBundle).not.toHaveBeenCalled();
  finish();
  expect(ports.squirrelQuitAndInstall).toHaveBeenCalledOnce();
});

it("handles Windows ed25519 per-user updates without publisher and rejects machine-wide ed25519 handoff", async () => {
  ports.releaseOverride = {
    platform: "win32",
    arch: "x64",
    signingMode: "ed25519",
    windowsScope: "user",
    publisher: undefined,
    location: path.join(ports.directory, "Tungstn Desktop"),
    quitInstall: true,
  };
  const cachedExe = path.join(ports.directory, "Tungstn-1.0.1-win-x64.exe");
  writeFileSync(cachedExe, bytes);
  ports.check.mockResolvedValue({
    isUpdateAvailable: true,
    updateInfo: { version: "1.0.1", files: [{ ...fileInfo, url: "Tungstn-1.0.1-win-x64.exe" }] },
  });
  ports.download.mockResolvedValue([cachedExe]);

  const service = new DesktopUpdates(() => {});
  await service.check(true);
  expect(ports.instances[0].kind).toBe("NsisUpdater");
  expect(ports.execFile).not.toHaveBeenCalled();
  expect(service.status.phase).toBe("ready");

  const finish = await service.handoff(true, () => {});
  expect(ports.execFile).toHaveBeenCalledOnce();
  const [, args] = ports.execFile.mock.calls[0] as [string, string[]];
  expect(args[0]).toBe("install-user-update");
  const payload = JSON.parse(Buffer.from(args[1], "base64").toString("utf8")) as Record<string, unknown>;
  expect(payload).toEqual({
    file: cachedExe,
    sha512: fileInfo.sha512,
    size: fileInfo.size,
    restart: true,
  });
  expect("publisher" in payload).toBe(false);
  finish();
  expect(ports.quit).toHaveBeenCalledOnce();

  // Machine-wide ed25519 handoff must be rejected even if reached directly.
  vi.clearAllMocks();
  ports.releaseOverride = {
    platform: "win32",
    arch: "x64",
    signingMode: "ed25519",
    windowsScope: "machine",
    publisher: undefined,
    location: path.join(ports.directory, "Tungstn Desktop"),
    quitInstall: false,
  };
  const machineService = new DesktopUpdates(() => {});
  await machineService.check(true);
  await expect(machineService.handoff(true, () => {})).rejects.toThrow("standalone installer");
  expect(ports.execFile).not.toHaveBeenCalled();
});

it("enforces Authenticode verify-update and publisher handoff in Windows authenticode mode", async () => {
  const publisher = "CN=Tungstn Example, O=Tungstn, C=US";
  ports.releaseOverride = {
    platform: "win32",
    arch: "x64",
    signingMode: "authenticode",
    windowsScope: "machine",
    publisher,
    location: path.join(ports.directory, "Tungstn Desktop"),
    quitInstall: false,
  };
  const cachedExe = path.join(ports.directory, "Tungstn-1.0.1-win-x64.exe");
  writeFileSync(cachedExe, bytes);
  ports.check.mockResolvedValue({
    isUpdateAvailable: true,
    updateInfo: { version: "1.0.1", files: [{ ...fileInfo, url: "Tungstn-1.0.1-win-x64.exe" }] },
  });
  ports.download.mockResolvedValue([cachedExe]);

  const service = new DesktopUpdates(() => {});
  await service.check(true);
  expect(ports.execFile).toHaveBeenCalledWith(
    expect.stringContaining("tungstn-system-helper.exe"),
    ["verify-update", cachedExe, publisher],
    { windowsHide: true },
  );

  await service.handoff(true, () => {});
  const handoffCall = ports.execFile.mock.calls.at(-1) as [string, string[]];
  expect(handoffCall[1][0]).toBe("request-machine-update");
  const payload = JSON.parse(Buffer.from(handoffCall[1][1], "base64").toString("utf8")) as Record<string, unknown>;
  expect(payload.publisher).toBe(publisher);
});

it("persists update mode atomically without leaving temporary files behind", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const service = new DesktopUpdates(() => {});
  await service.setMode("manual");
  expect(JSON.parse(readFileSync(path.join(ports.directory, "desktop-update-mode.json"), "utf8"))).toEqual({
    mode: "manual",
  });
  const leftoverTmp = readdirSync(ports.directory).filter((name) => name.includes(".tmp"));
  expect(leftoverTmp).toEqual([]);
});
