import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises as nodeFsPromises,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppAdapter } from "electron-updater/out/AppAdapter";
import * as electronUpdater from "electron-updater";
import type { UpdateInfo } from "electron-updater";
import type { ProviderRuntimeOptions } from "electron-updater/out/providers/Provider";
import {
  assertMacStagingDir,
  launchMacAppSwapOnExit,
  MacEd25519Updater,
  removeMacStagingDir,
  resolveUnpatchedFsPromises,
  stageMacAppBundle,
  type MacAppInstallDeps,
  type MacInstallFs,
} from "./macos-app-install";

let tempDir = "";

beforeEach(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), "macos-app-install-test-"));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function writeFixtureZip(content = "zip payload bytes") {
  const zipPath = path.join(tempDir, "Tungstn-1.0.1-mac-arm64.zip");
  const bytes = Buffer.from(content);
  writeFileSync(zipPath, bytes);
  return {
    zipPath,
    expected: {
      size: bytes.length,
      sha512: createHash("sha512").update(bytes).digest("base64"),
    },
  };
}

function createValidStagedBundle(
  stagingDir: string,
  {
    bundleId = "chat.tungstn.desktop",
    version = "1.0.1",
    asarContent = "asar-bytes",
    bundleName = "Tungstn Desktop.app",
    extraSetup,
  }: {
    bundleId?: string;
    version?: string;
    asarContent?: string;
    bundleName?: string;
    extraSetup?: (appRoot: string) => void;
  } = {},
) {
  const appRoot = path.join(stagingDir, bundleName);
  const contents = path.join(appRoot, "Contents");
  const resources = path.join(contents, "Resources");
  const frameworks = path.join(contents, "Frameworks", "Test.framework", "Versions", "A");
  mkdirSync(resources, { recursive: true });
  mkdirSync(frameworks, { recursive: true });
  writeFileSync(path.join(contents, "Info.plist"), JSON.stringify({
    CFBundleIdentifier: bundleId,
    CFBundleShortVersionString: version,
  }));
  writeFileSync(path.join(resources, "app.asar"), asarContent);
  writeFileSync(path.join(frameworks, "Test"), "framework-bin");
  // Valid relative framework symlink inside the bundle must be allowed.
  symlinkSync("A", path.join(contents, "Frameworks", "Test.framework", "Versions", "Current"));
  extraSetup?.(appRoot);
}

function makeDeps(setupBundle: (stagingDir: string) => void, overrides: Partial<MacAppInstallDeps> = {}): MacAppInstallDeps {
  return {
    async extractZip(_zipPath, stagingDir) {
      setupBundle(stagingDir);
    },
    async readInfoPlistJson(plistPath) {
      return readFileSync(plistPath, "utf8");
    },
    async verifyCodeSign() {},
    ...overrides,
  };
}

describe("MacEd25519Updater", () => {
  it("downloads the ZIP via executeDownload without touching Squirrel.Mac", async () => {
    const appUpdateYml = path.join(tempDir, "app-update.yml");
    writeFileSync(appUpdateYml, "provider: github\nowner: org\nrepo: dist\nupdaterCacheDirName: tungstn-test\n");
    const cacheDir = path.join(tempDir, "cache");
    const userDataDir = path.join(tempDir, "userData");
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(userDataDir, { recursive: true });

    const adapter: AppAdapter = {
      version: "1.0.0",
      name: "Tungstn Desktop",
      isPackaged: true,
      appUpdateConfigPath: appUpdateYml,
      userDataPath: userDataDir,
      baseCachePath: cacheDir,
      whenReady: async () => {},
      relaunch: () => {},
      quit: () => {},
      onQuit: () => {},
    };

    const zipBytes = Buffer.from("fake mac zip contents");
    const zipSha512 = createHash("sha512").update(zipBytes).digest("base64");
    const downloader = vi.fn(async (_url: URL, destination: string) => {
      writeFileSync(destination, zipBytes);
      return destination;
    });

    const updater = new MacEd25519Updater(adapter, downloader);
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;

    class StubProvider extends electronUpdater.Provider<UpdateInfo> {
      constructor(_options: unknown, _updater: unknown, runtime: ProviderRuntimeOptions) {
        super(runtime);
      }

      async getLatestVersion(): Promise<UpdateInfo> {
        return {
          version: "1.0.1",
          path: "Tungstn-1.0.1-mac-arm64.zip",
          sha512: zipSha512,
          releaseDate: "2026-12-11T00:00:00.000Z",
          files: [{ url: "Tungstn-1.0.1-mac-arm64.zip", size: zipBytes.length, sha512: zipSha512 }],
        };
      }

      resolveFiles(info: UpdateInfo) {
        return info.files.map(file => ({
          info: file,
          url: new URL("https://github.com/org/dist/releases/download/v1.0.1/" + file.url),
        }));
      }
    }

    updater.setFeedURL({ provider: "custom", updateProvider: StubProvider });
    const downloadedEvents: string[] = [];
    updater.on("update-downloaded", event => downloadedEvents.push(event.downloadedFile));

    const check = await updater.checkForUpdates();
    expect(check?.isUpdateAvailable).toBe(true);
    const files = await updater.downloadUpdate(check?.cancellationToken);
    expect(files).toHaveLength(1);
    expect(readFileSync(files[0])).toEqual(zipBytes);
    expect(downloadedEvents).toEqual(files);
    expect(downloader).toHaveBeenCalledOnce();
    expect(() => updater.quitAndInstall()).toThrow("atomic bundle handoff");
  });
});

describe("stageMacAppBundle", () => {
  it("stages and validates a sound macOS .app bundle including internal relative symlinks", async () => {
    const appsDir = path.join(tempDir, "Applications");
    mkdirSync(appsDir);
    const installedApp = path.join(appsDir, "Tungstn Desktop.app");
    mkdirSync(installedApp);
    const { zipPath, expected } = writeFixtureZip();
    const checkIntent = vi.fn();

    const staged = await stageMacAppBundle(
      zipPath,
      installedApp,
      expected,
      "1.0.1",
      "1.0.0",
      checkIntent,
      makeDeps(dir => createValidStagedBundle(dir)),
    );

    expect(path.dirname(staged.stagingDir)).toBe(appsDir);
    expect(staged.stagedApp).toBe(path.join(staged.stagingDir, "Tungstn Desktop.app"));
    expect(existsSync(staged.stagedApp)).toBe(true);
    expect(checkIntent).toHaveBeenCalledOnce();
  });

  it("rejects tampered archives, escaping symlinks, bad plists, codesign failure, empty asar, and cleans up staging", async () => {
    const appsDir = path.join(tempDir, "Applications");
    mkdirSync(appsDir);
    const installedApp = path.join(appsDir, "Tungstn Desktop.app");
    mkdirSync(installedApp);
    const { zipPath, expected } = writeFixtureZip();

    // Tampered ZIP rejected before staging dir created.
    await expect(stageMacAppBundle(
      zipPath,
      installedApp,
      { ...expected, sha512: createHash("sha512").update("other").digest("base64") },
      "1.0.1",
      "1.0.0",
      () => {},
      makeDeps(dir => createValidStagedBundle(dir)),
    )).rejects.toThrow("integrity");

    // Non-newer version rejected.
    await expect(stageMacAppBundle(
      zipPath,
      installedApp,
      expected,
      "1.0.0",
      "1.0.0",
      () => {},
      makeDeps(dir => createValidStagedBundle(dir, { version: "1.0.0" })),
    )).rejects.toThrow("strictly newer");

    // Escaping relative symlink rejected.
    const outsideFile = path.join(tempDir, "secret.txt");
    writeFileSync(outsideFile, "secret");
    await expect(stageMacAppBundle(
      zipPath,
      installedApp,
      expected,
      "1.0.1",
      "1.0.0",
      () => {},
      makeDeps(dir => createValidStagedBundle(dir, {
        extraSetup: appRoot => symlinkSync("../../../../secret.txt", path.join(appRoot, "Contents", "escape")),
      })),
    )).rejects.toThrow("escaping symlink");

    // Absolute symlink rejected.
    await expect(stageMacAppBundle(
      zipPath,
      installedApp,
      expected,
      "1.0.1",
      "1.0.0",
      () => {},
      makeDeps(dir => createValidStagedBundle(dir, {
        extraSetup: appRoot => symlinkSync(outsideFile, path.join(appRoot, "Contents", "abs")),
      })),
    )).rejects.toThrow("absolute symlink");

    // Broken symlink rejected.
    await expect(stageMacAppBundle(
      zipPath,
      installedApp,
      expected,
      "1.0.1",
      "1.0.0",
      () => {},
      makeDeps(dir => createValidStagedBundle(dir, {
        extraSetup: appRoot => symlinkSync("does-not-exist", path.join(appRoot, "Contents", "dangling")),
      })),
    )).rejects.toThrow("broken symlink");

    // Wrong CFBundleIdentifier rejected.
    await expect(stageMacAppBundle(
      zipPath,
      installedApp,
      expected,
      "1.0.1",
      "1.0.0",
      () => {},
      makeDeps(dir => createValidStagedBundle(dir, { bundleId: "com.evil.app" })),
    )).rejects.toThrow("identifier");

    // Mismatched CFBundleShortVersionString rejected.
    await expect(stageMacAppBundle(
      zipPath,
      installedApp,
      expected,
      "1.0.1",
      "1.0.0",
      () => {},
      makeDeps(dir => createValidStagedBundle(dir, { version: "1.0.2" })),
    )).rejects.toThrow("version");

    // codesign failure rejected.
    await expect(stageMacAppBundle(
      zipPath,
      installedApp,
      expected,
      "1.0.1",
      "1.0.0",
      () => {},
      makeDeps(dir => createValidStagedBundle(dir), {
        verifyCodeSign: async () => { throw new Error("codesign failed"); },
      }),
    )).rejects.toThrow("codesign failed");

    // Empty app.asar rejected.
    await expect(stageMacAppBundle(
      zipPath,
      installedApp,
      expected,
      "1.0.1",
      "1.0.0",
      () => {},
      makeDeps(dir => createValidStagedBundle(dir, { asarContent: "" })),
    )).rejects.toThrow("app.asar");

    // All failed staging directories must have been cleaned up.
    expect(readdirSync(appsDir)).toEqual(["Tungstn Desktop.app"]);
  });

  it("routes all staged bundle filesystem checks through the unpatched fs and rejects symlinked .asar entries", async () => {
    const appsDir = path.join(tempDir, "Applications");
    mkdirSync(appsDir);
    const installedApp = path.join(appsDir, "Tungstn Desktop.app");
    mkdirSync(installedApp);
    const { zipPath, expected } = writeFixtureZip();

    const realMkdir = nodeFsPromises.mkdir.bind(nodeFsPromises);
    const realLstat = nodeFsPromises.lstat.bind(nodeFsPromises);
    const realRealpath = nodeFsPromises.realpath.bind(nodeFsPromises);
    const realReaddir = nodeFsPromises.readdir.bind(nodeFsPromises);
    const realReadlink = nodeFsPromises.readlink.bind(nodeFsPromises);
    const realRm = nodeFsPromises.rm.bind(nodeFsPromises);

    const observedOps: string[] = [];
    const trackedFs: MacInstallFs = {
      mkdir: (targetPath, options) => {
        observedOps.push("mkdir");
        return realMkdir(targetPath, options);
      },
      lstat: (targetPath) => {
        observedOps.push(`lstat:${path.basename(targetPath)}`);
        return realLstat(targetPath);
      },
      realpath: (targetPath) => {
        observedOps.push("realpath");
        return realRealpath(targetPath);
      },
      readdir: (targetPath) => {
        observedOps.push("readdir");
        return realReaddir(targetPath);
      },
      readlink: (targetPath) => {
        observedOps.push("readlink");
        return realReadlink(targetPath);
      },
      rm: (targetPath, options) => {
        observedOps.push("rm");
        return realRm(targetPath, options);
      },
    };

    const nodeLstatSpy = vi.spyOn(nodeFsPromises, "lstat");
    const nodeRmSpy = vi.spyOn(nodeFsPromises, "rm");
    try {
      const staged = await stageMacAppBundle(
        zipPath,
        installedApp,
        expected,
        "1.0.1",
        "1.0.0",
        () => {},
        makeDeps(dir => createValidStagedBundle(dir, {
          extraSetup: appRoot => {
            const resources = path.join(appRoot, "Contents", "Resources");
            const unpacked = path.join(resources, "app.asar.unpacked");
            mkdirSync(unpacked, { recursive: true });
            writeFileSync(path.join(unpacked, "addon.node"), "native-addon");
            // Filenames starting with ".." inside the bundle must not be falsely rejected.
            writeFileSync(path.join(resources, "..metadata"), "ok");
            symlinkSync("..metadata", path.join(resources, "metadata-link"));
          },
        }), { fs: trackedFs }),
      );
      expect(existsSync(staged.stagedApp)).toBe(true);
      expect(observedOps).toContain("mkdir");
      // Each of these must be lstat'd twice on the unpatched fs: once in verifyNoEscapingSymlinks and once during explicit validation.
      expect(observedOps.filter(op => op === "lstat:app.asar")).toHaveLength(2);
      expect(observedOps.filter(op => op === "lstat:Info.plist")).toHaveLength(2);
      expect(observedOps.filter(op => op === "lstat:Contents")).toHaveLength(2);
      expect(observedOps.filter(op => op === "lstat:Resources")).toHaveLength(2);
      expect(observedOps).toContain("lstat:app.asar.unpacked");
      expect(observedOps).toContain("readdir");
      expect(observedOps).toContain("readlink");
      expect(observedOps).toContain("realpath");
      expect(nodeLstatSpy).not.toHaveBeenCalled();
      expect(nodeRmSpy).not.toHaveBeenCalled();

      await removeMacStagingDir(staged.stagingDir, trackedFs);
      expect(existsSync(staged.stagingDir)).toBe(false);
      expect(observedOps).toContain("rm");
      expect(nodeRmSpy).not.toHaveBeenCalled();

      // Escaping symlink ending in .asar must be detected by lstat and rejected.
      const outsideAsar = path.join(tempDir, "outside.asar");
      writeFileSync(outsideAsar, "outside-asar");
      await expect(stageMacAppBundle(
        zipPath,
        installedApp,
        expected,
        "1.0.1",
        "1.0.0",
        () => {},
        makeDeps(dir => createValidStagedBundle(dir, {
          extraSetup: appRoot => {
            symlinkSync("../../../../outside.asar", path.join(appRoot, "Contents", "Resources", "escape.asar"));
          },
        }), { fs: trackedFs }),
      )).rejects.toThrow("escaping symlink");

      // Internal symlink at Contents/Resources/app.asar must also be rejected.
      await expect(stageMacAppBundle(
        zipPath,
        installedApp,
        expected,
        "1.0.1",
        "1.0.0",
        () => {},
        makeDeps(dir => createValidStagedBundle(dir, {
          extraSetup: appRoot => {
            const resources = path.join(appRoot, "Contents", "Resources");
            rmSync(path.join(resources, "app.asar"));
            writeFileSync(path.join(resources, "real.asar"), "real-asar-bytes");
            symlinkSync("real.asar", path.join(resources, "app.asar"));
          },
        }), { fs: trackedFs }),
      )).rejects.toThrow("app.asar");

      // Symlinked Contents directory must be rejected even if it points inside the bundle.
      await expect(stageMacAppBundle(
        zipPath,
        installedApp,
        expected,
        "1.0.1",
        "1.0.0",
        () => {},
        makeDeps(dir => createValidStagedBundle(dir, {
          extraSetup: appRoot => {
            const altContents = path.join(appRoot, "AltContents");
            mkdirSync(path.join(altContents, "Resources"), { recursive: true });
            writeFileSync(path.join(altContents, "Info.plist"), JSON.stringify({
              CFBundleIdentifier: "chat.tungstn.desktop",
              CFBundleShortVersionString: "1.0.1",
            }));
            writeFileSync(path.join(altContents, "Resources", "app.asar"), "asar-bytes");
            rmSync(path.join(appRoot, "Contents"), { recursive: true, force: true });
            symlinkSync("AltContents", path.join(appRoot, "Contents"));
          },
        }), { fs: trackedFs }),
      )).rejects.toThrow("Contents directory");

      // Symlinked Contents/Resources directory must be rejected even if it points inside the bundle.
      await expect(stageMacAppBundle(
        zipPath,
        installedApp,
        expected,
        "1.0.1",
        "1.0.0",
        () => {},
        makeDeps(dir => createValidStagedBundle(dir, {
          extraSetup: appRoot => {
            const contents = path.join(appRoot, "Contents");
            const altResources = path.join(contents, "AltResources");
            mkdirSync(altResources, { recursive: true });
            writeFileSync(path.join(altResources, "app.asar"), "asar-bytes");
            rmSync(path.join(contents, "Resources"), { recursive: true, force: true });
            symlinkSync("AltResources", path.join(contents, "Resources"));
          },
        }), { fs: trackedFs }),
      )).rejects.toThrow("Resources directory");

      expect(nodeLstatSpy).not.toHaveBeenCalled();
      expect(nodeRmSpy).not.toHaveBeenCalled();
      expect(readdirSync(appsDir)).toEqual(["Tungstn Desktop.app"]);
    } finally {
      nodeLstatSpy.mockRestore();
      nodeRmSpy.mockRestore();
    }
  });

  it("preserves the original staging error and logs a sanitized warning when staging cleanup fails", async () => {
    const appsDir = path.join(tempDir, "Applications");
    mkdirSync(appsDir);
    const installedApp = path.join(appsDir, "Tungstn Desktop.app");
    mkdirSync(installedApp);
    const { zipPath, expected } = writeFixtureZip();

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rmMock = vi.fn(async () => {
      throw Object.assign(
        new Error("ENOTEMPTY: directory not empty, rmdir '/Users/alice/Applications/.tungstn-update-abc'"),
        { code: "ENOTEMPTY", syscall: "rmdir" },
      );
    });
    const failingCleanupFs: MacInstallFs = {
      mkdir: nodeFsPromises.mkdir,
      lstat: nodeFsPromises.lstat,
      realpath: nodeFsPromises.realpath,
      readdir: nodeFsPromises.readdir,
      readlink: nodeFsPromises.readlink,
      rm: rmMock,
    };

    try {
      await expect(stageMacAppBundle(
        zipPath,
        installedApp,
        expected,
        "1.0.1",
        "1.0.0",
        () => {},
        makeDeps(dir => createValidStagedBundle(dir), {
          verifyCodeSign: async () => { throw new Error("codesign verification rejected bundle"); },
          fs: failingCleanupFs,
        }),
      )).rejects.toThrow("codesign verification rejected bundle");

      expect(rmMock).toHaveBeenCalledOnce();
      expect(warnSpy).toHaveBeenCalledOnce();
      const warning = String(warnSpy.mock.calls[0]?.[0] ?? "");
      expect(warning).toContain("Failed to clean up macOS update staging directory");
      expect(warning).toContain("ENOTEMPTY (rmdir)");
      expect(warning).not.toContain("/Users/alice");
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("resolveUnpatchedFsPromises and removeMacStagingDir", () => {
  it("falls back to node:fs promises outside Electron", () => {
    const resolved = resolveUnpatchedFsPromises({ versions: {} });
    expect(resolved).toBe(nodeFsPromises);
  });

  it("loads original-fs promises in Electron without mutating process.noAsar", () => {
    const noAsarBefore = (process as NodeJS.Process & { noAsar?: boolean }).noAsar;
    const fakeOriginalFsPromises: MacInstallFs = {
      mkdir: vi.fn(),
      lstat: vi.fn(),
      realpath: vi.fn(),
      readdir: vi.fn(),
      readlink: vi.fn(),
      rm: vi.fn(),
    };
    const loadOriginalFs = vi.fn(() => ({ promises: fakeOriginalFsPromises }));

    const resolved = resolveUnpatchedFsPromises({
      versions: { electron: "45.8.0" },
      loadOriginalFs,
    });

    expect(loadOriginalFs).toHaveBeenCalledOnce();
    expect(resolved).toBe(fakeOriginalFsPromises);
    expect((process as NodeJS.Process & { noAsar?: boolean }).noAsar).toBe(noAsarBefore);
  });

  it("fails closed in Electron when original-fs cannot be loaded or lacks promises API", () => {
    expect(() => resolveUnpatchedFsPromises({
      versions: { electron: "45.8.0" },
      loadOriginalFs: () => {
        throw new Error("Cannot find module 'original-fs'");
      },
    })).toThrow("Electron original-fs module is unavailable");

    // Default loader in plain Node.js / Vitest also fails closed if Electron version is reported.
    expect(() => resolveUnpatchedFsPromises({
      versions: { electron: "45.8.0" },
    })).toThrow("Electron original-fs module is unavailable");

    expect(() => resolveUnpatchedFsPromises({
      versions: { electron: "45.8.0" },
      loadOriginalFs: () => ({ promises: { rm: nodeFsPromises.rm } }),
    })).toThrow("does not expose required promises API");

    expect(() => resolveUnpatchedFsPromises({
      versions: { electron: "45.8.0" },
      loadOriginalFs: () => null,
    })).toThrow("does not expose required promises API");

    const requiredMethods = ["mkdir", "lstat", "realpath", "readdir", "readlink", "rm"] as const;
    for (const omitted of requiredMethods) {
      const partial: Partial<MacInstallFs> = {
        mkdir: vi.fn(),
        lstat: vi.fn(),
        realpath: vi.fn(),
        readdir: vi.fn(),
        readlink: vi.fn(),
        rm: vi.fn(),
      };
      delete partial[omitted];
      expect(() => resolveUnpatchedFsPromises({
        versions: { electron: "45.8.0" },
        loadOriginalFs: () => ({ promises: partial }),
      })).toThrow("does not expose required promises API");
    }
  });

  it("rejects unsafe staging directories before invoking rm", async () => {
    const rmMock = vi.fn();
    const invalidDirs = [
      "/",
      "/Applications",
      ".",
      "",
      "/Applications/Tungstn Desktop.app",
      "/Applications/.tungstn-update-1/..",
      "/Applications/.tungstn-update-1/",
      "/Applications/.tungstn-update-1\0",
      "/Applications/.tungstn-update-",
      "/Applications/.tungstn-update-..",
    ];

    for (const dir of invalidDirs) {
      expect(() => assertMacStagingDir(dir)).toThrow("Invalid macOS update staging directory");
      await expect(removeMacStagingDir(dir, { rm: rmMock })).rejects.toThrow("Invalid macOS update staging directory");
    }
    expect(rmMock).not.toHaveBeenCalled();
  });

  it("removes a staging directory containing app.asar recursively", async () => {
    const stagingDir = path.join(tempDir, ".tungstn-update-rm-test");
    createValidStagedBundle(stagingDir);
    expect(existsSync(path.join(stagingDir, "Tungstn Desktop.app", "Contents", "Resources", "app.asar"))).toBe(true);

    await removeMacStagingDir(stagingDir);
    expect(existsSync(stagingDir)).toBe(false);
  });
});

describe("launchMacAppSwapOnExit validation", () => {
  it("rejects unsafe stagingDir or stagedApp equal to stagingDir", async () => {
    const installedApp = path.join(tempDir, "Tungstn Desktop.app");
    const stagingDir = path.join(tempDir, ".tungstn-update-1");
    const validStagedApp = path.join(stagingDir, "Tungstn Desktop.app");

    await expect(launchMacAppSwapOnExit({
      pid: process.pid,
      installedApp,
      stagedApp: stagingDir,
      stagingDir,
      restart: true,
    })).rejects.toThrow("Staged app must reside inside its staging directory");

    for (const badStagingDir of [
      "/",
      "/Applications",
      ".",
      "",
      "/Applications/Tungstn Desktop.app",
      "/Applications/.tungstn-update-1/..",
      path.join(tempDir, "not-a-staging-dir"),
    ]) {
      await expect(launchMacAppSwapOnExit({
        pid: process.pid,
        installedApp,
        stagedApp: validStagedApp,
        stagingDir: badStagingDir,
        restart: true,
      })).rejects.toThrow("Invalid macOS update staging directory");
    }
  });
});

describe("launchMacAppSwapOnExit", () => {
  it.skipIf(process.platform === "win32")(
    "waits for PID exit, atomically swaps bundles, cleans backup/staging, and respects restart flag",
    async () => {
      const appsDir = path.join(tempDir, "Apps with spaces");
      mkdirSync(appsDir);
      const installedApp = path.join(appsDir, "Tungstn Desktop.app");
      mkdirSync(installedApp);
      writeFileSync(path.join(installedApp, "version.txt"), "1.0.0");

      const stagingDir = path.join(appsDir, ".tungstn-update-test-1");
      const stagedApp = path.join(stagingDir, "Tungstn Desktop.app");
      mkdirSync(stagedApp, { recursive: true });
      writeFileSync(path.join(stagedApp, "version.txt"), "1.0.1");

      const openLog = path.join(tempDir, "open.log");
      const fakeOpen = path.join(tempDir, "fake-open.sh");
      writeFileSync(fakeOpen, `#!/bin/sh\nprintf '%s\\n' "$@" > "${openLog}"\n`);
      chmodSync(fakeOpen, 0o755);

      const sleeper = spawn("/bin/sh", ["-c", "/bin/sleep 0.2"]);
      expect(sleeper.pid).toBeGreaterThan(0);

      await launchMacAppSwapOnExit({
        pid: sleeper.pid!,
        installedApp,
        stagedApp,
        stagingDir,
        restart: true,
        openCommand: fakeOpen,
      });

      await vi.waitFor(() => {
        expect(readFileSync(path.join(installedApp, "version.txt"), "utf8")).toBe("1.0.1");
        expect(existsSync(openLog)).toBe(true);
      }, { timeout: 5000 });

      expect(readFileSync(openLog, "utf8").trim().split("\n")).toEqual(["-n", installedApp]);
      expect(readdirSync(appsDir)).toEqual(["Tungstn Desktop.app"]);

      // Now test quit-install (restart: false) and confirm open is not invoked.
      rmSync(openLog);
      const stagingDir2 = path.join(appsDir, ".tungstn-update-test-2");
      const stagedApp2 = path.join(stagingDir2, "Tungstn Desktop.app");
      mkdirSync(stagedApp2, { recursive: true });
      writeFileSync(path.join(stagedApp2, "version.txt"), "1.0.2");
      const sleeper2 = spawn("/bin/sh", ["-c", "/bin/sleep 0.1"]);

      await launchMacAppSwapOnExit({
        pid: sleeper2.pid!,
        installedApp,
        stagedApp: stagedApp2,
        stagingDir: stagingDir2,
        restart: false,
        openCommand: fakeOpen,
      });

      await vi.waitFor(() => {
        expect(readFileSync(path.join(installedApp, "version.txt"), "utf8")).toBe("1.0.2");
        expect(existsSync(stagingDir2)).toBe(false);
      }, { timeout: 5000 });
      expect(existsSync(openLog)).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "rolls back to the original bundle when moving the staged app into place fails and avoids shell interpolation",
    async () => {
      const markerName = "tungstn-shell-injection-marker-" + process.pid;
      const pwned = path.resolve(markerName);
      const appsDir = path.join(tempDir, `$(touch ${markerName})`);
      mkdirSync(appsDir);
      const installedApp = path.join(appsDir, "Tungstn Desktop.app");
      mkdirSync(installedApp);
      writeFileSync(path.join(installedApp, "version.txt"), "1.0.0");

      const stagingDir = path.join(appsDir, ".tungstn-update-rollback");
      mkdirSync(stagingDir);
      const missingStagedApp = path.join(stagingDir, "Tungstn Desktop.app");
      const sleeper = spawn("/bin/sh", ["-c", "/bin/sleep 0.1"]);

      try {
        await launchMacAppSwapOnExit({
          pid: sleeper.pid!,
          installedApp,
          stagedApp: missingStagedApp,
          stagingDir,
          restart: true,
          openCommand: "/bin/false",
        });

        await vi.waitFor(() => {
          expect(existsSync(stagingDir)).toBe(false);
        }, { timeout: 5000 });

        expect(readFileSync(path.join(installedApp, "version.txt"), "utf8")).toBe("1.0.0");
        expect(readdirSync(appsDir)).toEqual(["Tungstn Desktop.app"]);
        expect(existsSync(pwned)).toBe(false);
      } finally {
        rmSync(pwned, { force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "cleans up staging without touching the installed bundle if the old PID does not exit before timeout",
    async () => {
      const appsDir = path.join(tempDir, "TimeoutApps");
      mkdirSync(appsDir);
      const installedApp = path.join(appsDir, "Tungstn Desktop.app");
      mkdirSync(installedApp);
      writeFileSync(path.join(installedApp, "version.txt"), "1.0.0");

      const stagingDir = path.join(appsDir, ".tungstn-update-timeout");
      const stagedApp = path.join(stagingDir, "Tungstn Desktop.app");
      mkdirSync(stagedApp, { recursive: true });
      writeFileSync(path.join(stagedApp, "version.txt"), "1.0.1");

      const longSleeper = spawn("/bin/sh", ["-c", "/bin/sleep 10"]);
      try {
        await launchMacAppSwapOnExit({
          pid: longSleeper.pid!,
          installedApp,
          stagedApp,
          stagingDir,
          restart: true,
          openCommand: "/bin/false",
          waitTimeoutDeciseconds: 2,
        });

        await vi.waitFor(() => {
          expect(existsSync(stagingDir)).toBe(false);
        }, { timeout: 5000 });

        expect(readFileSync(path.join(installedApp, "version.txt"), "utf8")).toBe("1.0.0");
      } finally {
        longSleeper.kill("SIGKILL");
      }
    },
  );
});
