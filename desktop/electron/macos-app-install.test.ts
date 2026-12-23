import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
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
  launchMacAppSwapOnExit,
  MacEd25519Updater,
  stageMacAppBundle,
  type MacAppInstallDeps,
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
