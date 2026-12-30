import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as nodeFsPromises } from "node:fs";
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
import { formatSanitizedError } from "./error-log";

const execFileAsync = promisify(execFile);

const MAC_BUNDLE_NAME = "Tungstn Desktop.app";
const MAC_BUNDLE_ID = "chat.tungstn.desktop";
const MAC_STAGING_DIR_NAME_PATTERN = /^\.tungstn-update-[A-Za-z0-9._-]+$/;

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

export interface MacInstallFs {
  mkdir(targetPath: string, options?: { mode?: number }): Promise<string | undefined | void>;
  lstat(targetPath: string): Promise<{
    isSymbolicLink(): boolean;
    isDirectory(): boolean;
    isFile(): boolean;
    size: number;
  }>;
  realpath(targetPath: string): Promise<string>;
  readdir(targetPath: string): Promise<string[]>;
  readlink(targetPath: string): Promise<string>;
  rm(targetPath: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
}

export interface UnpatchedFsResolverOptions {
  versions?: Partial<NodeJS.ProcessVersions> & { electron?: string };
  loadOriginalFs?: () => { promises?: Partial<MacInstallFs> } | null | undefined;
}

function defaultLoadOriginalFs(): { promises?: Partial<MacInstallFs> } {
  // Electron patches node:fs to treat .asar archives as virtual directories.
  // Load original-fs directly instead of toggling process-global process.noAsar.
  return require("original-fs") as { promises?: Partial<MacInstallFs> };
}

export function resolveUnpatchedFsPromises(
  options: UnpatchedFsResolverOptions = {},
): MacInstallFs {
  const versions = options.versions ?? process.versions;
  if (!versions.electron) {
    return nodeFsPromises;
  }
  const loadOriginalFs = options.loadOriginalFs ?? defaultLoadOriginalFs;
  let originalFs: { promises?: Partial<MacInstallFs> } | null | undefined;
  try {
    originalFs = loadOriginalFs();
  } catch (error) {
    throw new Error(
      `Electron original-fs module is unavailable: ${formatSanitizedError(error)}`,
      { cause: error },
    );
  }
  const promises = originalFs?.promises;
  if (
    !promises
    || typeof promises.mkdir !== "function"
    || typeof promises.lstat !== "function"
    || typeof promises.realpath !== "function"
    || typeof promises.readdir !== "function"
    || typeof promises.readlink !== "function"
    || typeof promises.rm !== "function"
  ) {
    throw new Error("Electron original-fs module does not expose required promises API");
  }
  return promises as MacInstallFs;
}

export function assertMacStagingDir(stagingDir: string): void {
  if (
    typeof stagingDir !== "string"
    || stagingDir.length === 0
    || stagingDir.includes("\0")
    || !path.isAbsolute(stagingDir)
    || path.resolve(stagingDir) !== stagingDir
    || path.dirname(stagingDir) === stagingDir
  ) {
    throw new Error("Invalid macOS update staging directory");
  }
  const base = path.basename(stagingDir);
  if (!MAC_STAGING_DIR_NAME_PATTERN.test(base) || base.includes("..")) {
    throw new Error("Invalid macOS update staging directory");
  }
}

export async function removeMacStagingDir(
  stagingDir: string,
  fsPromises?: Pick<MacInstallFs, "rm">,
): Promise<void> {
  assertMacStagingDir(stagingDir);
  const fs = fsPromises ?? resolveUnpatchedFsPromises();
  await fs.rm(stagingDir, { recursive: true, force: true });
}

export interface MacAppInstallDeps {
  extractZip: (zipPath: string, stagingDir: string) => Promise<void>;
  readInfoPlistJson: (plistPath: string) => Promise<string>;
  verifyCodeSign: (stagedApp: string) => Promise<void>;
  fs?: MacInstallFs;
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
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

async function verifyNoEscapingSymlinks(
  rootDir: string,
  currentDir: string,
  fsPromises: Pick<MacInstallFs, "readdir" | "lstat" | "readlink" | "realpath">,
): Promise<void> {
  const entries = await fsPromises.readdir(currentDir);
  for (const entryName of entries) {
    const entryPath = path.join(currentDir, entryName);
    const stat = await fsPromises.lstat(entryPath);
    if (stat.isSymbolicLink()) {
      const rawTarget = await fsPromises.readlink(entryPath);
      if (path.isAbsolute(rawTarget)) {
        throw new Error("Staged macOS bundle contains an absolute symlink");
      }
      const lexicalTarget = path.resolve(path.dirname(entryPath), rawTarget);
      if (!isInsideRoot(rootDir, lexicalTarget)) {
        throw new Error("Staged macOS bundle contains an escaping symlink");
      }
      let resolvedTarget: string;
      try {
        resolvedTarget = await fsPromises.realpath(entryPath);
      } catch {
        throw new Error("Staged macOS bundle contains a broken symlink");
      }
      if (!isInsideRoot(rootDir, resolvedTarget)) {
        throw new Error("Staged macOS bundle symlink resolves outside the bundle");
      }
    } else if (stat.isDirectory()) {
      await verifyNoEscapingSymlinks(rootDir, entryPath, fsPromises);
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
  const fsPromises = deps.fs ?? resolveUnpatchedFsPromises();
  await verifyPackage(zipPath, expected);

  const parentDir = path.dirname(installedAppPath);
  const stagingDir = path.join(parentDir, ".tungstn-update-" + randomUUID());
  await fsPromises.mkdir(stagingDir, { mode: 0o700 });

  try {
    await deps.extractZip(zipPath, stagingDir);

    const stagedApp = path.join(stagingDir, MAC_BUNDLE_NAME);
    const stagedStat = await fsPromises.lstat(stagedApp);
    if (stagedStat.isSymbolicLink() || !stagedStat.isDirectory()) {
      throw new Error("Staged macOS bundle is missing or invalid");
    }

    const realStagedApp = await fsPromises.realpath(stagedApp);
    await verifyNoEscapingSymlinks(realStagedApp, realStagedApp, fsPromises);

    const contentsDir = path.join(realStagedApp, "Contents");
    const contentsStat = await fsPromises.lstat(contentsDir);
    if (contentsStat.isSymbolicLink() || !contentsStat.isDirectory()) {
      throw new Error("Staged macOS Contents directory is missing or invalid");
    }

    const plistPath = path.join(contentsDir, "Info.plist");
    const plistStat = await fsPromises.lstat(plistPath);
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

    const resourcesDir = path.join(contentsDir, "Resources");
    const resourcesStat = await fsPromises.lstat(resourcesDir);
    if (resourcesStat.isSymbolicLink() || !resourcesStat.isDirectory()) {
      throw new Error("Staged macOS Resources directory is missing or invalid");
    }

    const asarPath = path.join(resourcesDir, "app.asar");
    const asarStat = await fsPromises.lstat(asarPath);
    if (asarStat.isSymbolicLink() || !asarStat.isFile() || asarStat.size <= 0) {
      throw new Error("Staged macOS app.asar is missing or empty");
    }

    checkIntent();
    return { stagingDir, stagedApp };
  } catch (error) {
    try {
      await removeMacStagingDir(stagingDir, fsPromises);
    } catch (cleanupError) {
      console.warn(
        `[desktop-updates] Failed to clean up macOS update staging directory: ${formatSanitizedError(cleanupError)}`,
      );
    }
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
  if (
    typeof installedApp !== "string"
    || typeof stagedApp !== "string"
    || installedApp.includes("\0")
    || stagedApp.includes("\0")
    || !path.isAbsolute(installedApp)
    || !path.isAbsolute(stagedApp)
  ) {
    return Promise.reject(new Error("macOS swap requires absolute paths"));
  }
  try {
    assertMacStagingDir(stagingDir);
  } catch (error) {
    return Promise.reject(error);
  }
  const canonicalStagedApp = path.resolve(stagedApp);
  if (canonicalStagedApp !== stagedApp || canonicalStagedApp === stagingDir || !isInsideRoot(stagingDir, canonicalStagedApp)) {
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
