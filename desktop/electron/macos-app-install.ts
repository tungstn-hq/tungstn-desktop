import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import * as electronUpdater from "electron-updater";
import type { AppAdapter } from "electron-updater/out/AppAdapter";
import type {
  DownloadExecutorResult,
  DownloadExecutorTask,
  DownloadUpdateOptions,
} from "electron-updater/out/AppUpdater";
import { compareVersions, stableVersion } from "../shared/desktop-release.cjs";
import { verifyPackage } from "./appimage-install";

const execFileAsync = promisify(execFile);

const MAC_BUNDLE_NAME = "Tungstn Desktop.app";
const MAC_BUNDLE_ID = "chat.tungstn.desktop";

type TaskDownloadOptions = Parameters<DownloadExecutorTask["task"]>[1];

interface UpdaterHttpExecutor {
  download(url: URL, destination: string, options: TaskDownloadOptions): Promise<string>;
}

export class MacEd25519Updater extends electronUpdater.AppUpdater {
  private readonly customDownloader?: UpdaterHttpExecutor["download"];

  constructor(appAdapter?: AppAdapter, customDownloader?: UpdaterHttpExecutor["download"]) {
    super(null, appAdapter);
    this.customDownloader = customDownloader;
  }

  protected override async doDownloadUpdate(
    downloadUpdateOptions: DownloadUpdateOptions,
  ): Promise<DownloadExecutorResult> {
    const provider = downloadUpdateOptions.updateInfoAndProvider.provider;
    const files = provider.resolveFiles(downloadUpdateOptions.updateInfoAndProvider.info);
    const zipFileInfo = files.find(
      file => file.info.url.endsWith(".zip") || file.url.pathname.endsWith(".zip"),
    );
    if (!zipFileInfo) {
      throw new Error("ZIP file not provided in macOS update manifest");
    }

    return this.executeDownload({
      fileExtension: "zip",
      fileInfo: zipFileInfo,
      downloadUpdateOptions,
      task: async (destinationFile, downloadOptions) => {
        if (this.customDownloader) {
          await this.customDownloader(zipFileInfo.url, destinationFile, downloadOptions);
          return;
        }
        const executor = (this as unknown as { httpExecutor?: UpdaterHttpExecutor | null }).httpExecutor;
        if (!executor) {
          throw new Error("HTTP executor unavailable for macOS update download");
        }
        await executor.download(zipFileInfo.url, destinationFile, downloadOptions);
      },
      done: async event => {
        this.dispatchUpdateDownloaded(event);
      },
    });
  }

  override quitAndInstall(): void {
    throw new Error("MacEd25519Updater installs via atomic bundle handoff, not Squirrel.Mac");
  }
}

export interface MacAppInstallDeps {
  extractZip: (zipPath: string, stagingDir: string) => Promise<void>;
  readInfoPlistJson: (plistPath: string) => Promise<string>;
  verifyCodeSign: (stagedApp: string) => Promise<void>;
}

export const defaultMacAppInstallDeps: MacAppInstallDeps = {
  async extractZip(zipPath, stagingDir) {
    await execFileAsync("/usr/bin/ditto", ["-x", "-k", zipPath, stagingDir]);
  },
  async readInfoPlistJson(plistPath) {
    const { stdout } = await execFileAsync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plistPath]);
    return stdout;
  },
  async verifyCodeSign(stagedApp) {
    await execFileAsync("/usr/bin/codesign", ["--verify", "--deep", "--strict", stagedApp]);
  },
};

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function verifyNoEscapingSymlinks(rootDir: string, currentDir = rootDir): Promise<void> {
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(currentDir, entry.name);
    const stat = await fs.lstat(entryPath);
    if (stat.isSymbolicLink()) {
      const rawTarget = await fs.readlink(entryPath);
      if (path.isAbsolute(rawTarget)) {
        throw new Error("Staged macOS bundle contains an absolute symlink");
      }
      const lexicalTarget = path.resolve(path.dirname(entryPath), rawTarget);
      if (!isInsideRoot(rootDir, lexicalTarget)) {
        throw new Error("Staged macOS bundle contains an escaping symlink");
      }
      let resolvedTarget: string;
      try {
        resolvedTarget = await fs.realpath(entryPath);
      } catch {
        throw new Error("Staged macOS bundle contains a broken symlink");
      }
      if (!isInsideRoot(rootDir, resolvedTarget)) {
        throw new Error("Staged macOS bundle symlink resolves outside the bundle");
      }
    } else if (stat.isDirectory()) {
      await verifyNoEscapingSymlinks(rootDir, entryPath);
    }
  }
}

export interface StagedMacAppBundle {
  stagingDir: string;
  stagedApp: string;
}

export async function stageMacAppBundle(
  zipPath: string,
  installedAppPath: string,
  expected: { size?: number; sha512: string },
  expectedVersion: string,
  currentVersion: string,
  checkIntent: () => void = () => {},
  deps: MacAppInstallDeps = defaultMacAppInstallDeps,
): Promise<StagedMacAppBundle> {
  if (!stableVersion(expectedVersion) || !stableVersion(currentVersion)
    || compareVersions(expectedVersion, currentVersion) <= 0) {
    throw new Error("Staged macOS update must be strictly newer than the installed version");
  }
  if (!path.isAbsolute(installedAppPath) || !installedAppPath.endsWith(".app")) {
    throw new Error("Expected an absolute macOS .app bundle path");
  }
  await verifyPackage(zipPath, expected);

  const parentDir = path.dirname(installedAppPath);
  const stagingDir = path.join(parentDir, ".tungstn-update-" + randomUUID());
  await fs.mkdir(stagingDir, { mode: 0o700 });

  try {
    await deps.extractZip(zipPath, stagingDir);

    const stagedApp = path.join(stagingDir, MAC_BUNDLE_NAME);
    const stagedStat = await fs.lstat(stagedApp);
    if (stagedStat.isSymbolicLink() || !stagedStat.isDirectory()) {
      throw new Error("Staged macOS bundle is missing or invalid");
    }

    const realStagedApp = await fs.realpath(stagedApp);
    await verifyNoEscapingSymlinks(realStagedApp);

    const plistPath = path.join(realStagedApp, "Contents", "Info.plist");
    const plistStat = await fs.lstat(plistPath);
    if (plistStat.isSymbolicLink() || !plistStat.isFile()) {
      throw new Error("Staged macOS Info.plist is missing or invalid");
    }
    const plist = JSON.parse(await deps.readInfoPlistJson(plistPath)) as {
      CFBundleIdentifier?: unknown;
      CFBundleShortVersionString?: unknown;
    };
    if (plist.CFBundleIdentifier !== MAC_BUNDLE_ID) {
      throw new Error("Staged macOS bundle identifier mismatch");
    }
    if (typeof plist.CFBundleShortVersionString !== "string"
      || plist.CFBundleShortVersionString !== expectedVersion
      || compareVersions(plist.CFBundleShortVersionString, currentVersion) <= 0) {
      throw new Error("Staged macOS bundle version mismatch");
    }

    await deps.verifyCodeSign(realStagedApp);

    const asarPath = path.join(realStagedApp, "Contents", "Resources", "app.asar");
    const asarStat = await fs.lstat(asarPath);
    if (asarStat.isSymbolicLink() || !asarStat.isFile() || asarStat.size <= 0) {
      throw new Error("Staged macOS app.asar is missing or empty");
    }

    checkIntent();
    return { stagingDir, stagedApp };
  } catch (error) {
    await fs.rm(stagingDir, { recursive: true, force: true });
    throw error;
  }
}

export interface MacAppSwapOptions {
  pid: number;
  installedApp: string;
  stagedApp: string;
  stagingDir: string;
  restart: boolean;
  openCommand?: string;
  shellPath?: string;
  waitTimeoutDeciseconds?: number;
}

const MAC_APP_SWAP_SCRIPT = [
  'pid="$1"',
  'installed="$2"',
  'staged="$3"',
  'staging_dir="$4"',
  'backup="$5"',
  'restart="$6"',
  'open_cmd="$7"',
  'remaining="$8"',
  'while kill -0 "$pid" 2>/dev/null; do',
  '  if [ "$remaining" -le 0 ]; then',
  '    rm -rf -- "$staging_dir"',
  '    exit 1',
  '  fi',
  '  remaining=$((remaining - 1))',
  '  /bin/sleep 0.1',
  'done',
  'if ! mv -- "$installed" "$backup"; then',
  '  rm -rf -- "$staging_dir"',
  '  exit 1',
  'fi',
  'if ! mv -- "$staged" "$installed"; then',
  '  mv -- "$backup" "$installed" || true',
  '  rm -rf -- "$staging_dir"',
  '  exit 1',
  'fi',
  'rm -rf -- "$backup" "$staging_dir"',
  'if [ "$restart" = "1" ]; then',
  '  "$open_cmd" -n "$installed"',
  'fi',
].join("\n");

export function launchMacAppSwapOnExit({
  pid,
  installedApp,
  stagedApp,
  stagingDir,
  restart,
  openCommand = "/usr/bin/open",
  shellPath = "/bin/sh",
  waitTimeoutDeciseconds = 600,
}: MacAppSwapOptions): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return Promise.reject(new Error("Invalid macOS swap PID"));
  }
  if (!path.isAbsolute(installedApp) || !path.isAbsolute(stagedApp) || !path.isAbsolute(stagingDir)) {
    return Promise.reject(new Error("macOS swap requires absolute paths"));
  }
  if (!isInsideRoot(stagingDir, stagedApp)) {
    return Promise.reject(new Error("Staged app must reside inside its staging directory"));
  }
  if (!Number.isInteger(waitTimeoutDeciseconds) || waitTimeoutDeciseconds <= 0) {
    return Promise.reject(new Error("Invalid macOS swap timeout"));
  }

  const backupApp = path.join(path.dirname(installedApp), ".tungstn-backup-" + randomUUID());
  const args = [
    "-c",
    MAC_APP_SWAP_SCRIPT,
    "tungstn-mac-swap",
    String(pid),
    installedApp,
    stagedApp,
    stagingDir,
    backupApp,
    restart ? "1" : "0",
    openCommand,
    String(waitTimeoutDeciseconds),
  ];

  return new Promise((resolve, reject) => {
    const child = spawn(shellPath, args, { detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}
