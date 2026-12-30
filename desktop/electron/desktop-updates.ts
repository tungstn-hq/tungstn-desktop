import { app, autoUpdater as squirrel, shell } from "electron";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { AppImageUpdater, MacUpdater, NsisUpdater, type AppUpdater, type UpdateInfo } from "electron-updater";
import { compareVersions, stableVersion } from "../shared/desktop-release.cjs";
import { verifyPackage, installAppImage } from "./appimage-install";
import {
  launchMacAppSwapOnExit,
  MacEd25519Updater,
  removeMacStagingDir,
  stageMacAppBundle,
} from "./macos-app-install";
import { formatSanitizedError } from "./error-log";
import { desktopReleaseProvider } from "./desktop-update-provider";
import { installedUpdateTarget, type Installation } from "./desktop-update-installation";
import { isDesktopUpdateMode, type DesktopUpdateMode, type DesktopUpdateStatus } from "./desktop-update-types";

interface Attempts { version: string; failures: number; intended: boolean }
interface UpdateCheck { manual: boolean; controller: AbortController; candidate?: string }
const fourHours = 4 * 60 * 60 * 1000;

function writeJsonAtomically(file: string, value: unknown): void {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const tmp = path.join(directory, `.${path.basename(file)}.${randomUUID()}.tmp`);
  try {
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(value));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    if (process.platform !== "win32") {
      const dirFd = fs.openSync(directory, "r");
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

async function windowsHelper(action: string, args: string[]) {
  await promisify(execFile)(path.join(process.resourcesPath, "tungstn-system-helper.exe"), [action, ...args], { windowsHide: true });
}

function launchInstaller(executable: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

// Chromium's Linux relaunch helper sets no_new_privs, which prevents fusermount
// from mounting the replacement image. Wait until the old process exits so the
// new AppImage opens its profile after Electron releases the single-instance lock.
function relaunchAppImageOnExit(file: string): Promise<void> {
  const args = process.argv.slice(1).filter(arg => /^--(?:ozone-platform|password-store)=/.test(arg));
  const waitForExit = 'while [ -d "/proc/$1" ]; do /bin/sleep 0.1; done; shift; exec "$@"';
  return launchInstaller("/bin/sh", ["-c", waitForExit, "tungstn-restart", String(process.pid), file,
    "--user-data-dir=" + app.getPath("userData"), ...args]);
}

function stageMacUpdate(): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => { squirrel.removeListener("error", failed); squirrel.removeListener("update-downloaded", staged); };
    const failed = (error: Error) => { cleanup(); reject(error); };
    const staged = () => { cleanup(); resolve(); };
    squirrel.once("error", failed);
    squirrel.once("update-downloaded", staged);
    try { squirrel.checkForUpdates(); } catch (error) { failed(error as Error); }
  });
}

export class DesktopUpdates {
  status: DesktopUpdateStatus = { phase: "idle", mode: "automatic" };
  private updater?: AppUpdater;
  private installation: Installation = {};
  private initialized?: Promise<void>;
  private inFlight?: { request: UpdateCheck; done: Promise<void> };
  private timer?: NodeJS.Timeout;
  private wakeTimer?: NodeJS.Timeout;
  private lastCheck = 0;
  private file?: { path: string; info: UpdateInfo };
  private attempts?: Attempts;
  private started = false;

  constructor(private readonly publish: (status: DesktopUpdateStatus) => void) {}

  private set(status: Omit<DesktopUpdateStatus, "mode">, mode = this.status.mode) {
    this.status = { ...status, mode };
    this.publish(this.status);
  }

  private modePath() { return path.join(app.getPath("userData"), "desktop-update-mode.json"); }

  private readMode(): DesktopUpdateMode {
    try {
      const saved = JSON.parse(fs.readFileSync(this.modePath(), "utf8"));
      return isDesktopUpdateMode(saved?.mode) ? saved.mode : "manual";
    } catch (error) {
      // A missing preference is a first run. An unreadable preference must not enable background downloads.
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? "automatic" : "manual";
    }
  }

  async setMode(mode: DesktopUpdateMode) {
    await this.initialize();
    const previous = this.status.mode;
    if (mode === previous) return;
    if (this.status.phase === "installing") throw new Error("Installation in progress");
    writeJsonAtomically(this.modePath(), { mode });

    let next: Omit<DesktopUpdateStatus, "mode"> = this.status;
    if (mode === "manual") {
      this.clearTimers();
      const request = this.inFlight?.request;
      if (request && !request.manual) {
        request.controller.abort();
        if (next.phase === "checking" || next.phase === "downloading") next = { phase: "idle" };
      }
    }
    this.set(next, mode);
    if (previous === "manual") this.startBackgroundChecks();
  }

  private journalPath() { return path.join(app.getPath("userData"), "desktop-update-attempt.json"); }

  private record(version: string, failures: number, intended: boolean) {
    const record = { version, failures, intended };
    this.attempts = record;
    writeJsonAtomically(this.journalPath(), record);
  }

  initialize(): Promise<void> {
    return this.initialized ??= this.configure().catch(() => this.set({ phase: "unavailable", guidance: "installer" }));
  }

  private async configure() {
    const mode = this.readMode();
    if (mode !== this.status.mode) this.set(this.status, mode);
    this.installation = await installedUpdateTarget();
    const { release, guidance } = this.installation;
    if (!release) { this.set({ phase: "unavailable", guidance }); return; }
    let updater: AppUpdater;
    if (release.platform === "linux") {
      updater = new AppImageUpdater();
    } else if (release.platform === "darwin") {
      updater = release.signingMode === "adhoc" ? new MacEd25519Updater() : new MacUpdater();
    } else {
      updater = new NsisUpdater();
    }
    if (updater instanceof NsisUpdater) {
      if (release.signingMode === "authenticode") {
        // NSIS checks downloads itself before returning them, including temporary paths.
        updater.verifyUpdateCodeSignature = async (_publishers, file) => {
          if (!release.publisher) throw new Error("Missing Windows publisher");
          await windowsHelper("verify-update", [file, release.publisher]);
          return null;
        };
      } else {
        // Ed25519 mode relies on the signed manifest, SHA-512 verification, and helper PE checks.
        updater.verifyUpdateCodeSignature = async () => null;
      }
    }
    updater.autoInstallOnAppQuit = false;
    updater.autoDownload = false;
    updater.allowPrerelease = false;
    updater.allowDowngrade = false;
    updater.disableWebInstaller = true;
    const publicKey = release.releasePublicKey;
    updater.setFeedURL({ provider: "custom", updateProvider: desktopReleaseProvider(release.repository, release.platform, publicKey,
      version => {
        const request = this.inFlight?.request;
        if (!request) return;
        request.candidate = version;
        if (!request.manual && this.attempts?.version === version && this.attempts.failures >= 2) {
          throw new Error("Automatic attempts paused");
        }
      }, () => this.inFlight?.request.controller.signal) });
    updater.on("error", () => { /* check, download and native handoff report through their promises */ });
    updater.on("download-progress", event => {
      if (this.status.phase === "downloading") this.set({ ...this.status, percent: Math.max(0, Math.min(100, Math.round(event.percent))) });
    });
    this.updater = updater;
    try {
      const saved: Attempts = JSON.parse(fs.readFileSync(this.journalPath(), "utf8"));
      if (stableVersion(saved.version) && Number.isSafeInteger(saved.failures) && saved.failures >= 0
        && compareVersions(saved.version, app.getVersion()) > 0) {
        this.attempts = saved;
        if (saved.intended) {
          this.record(saved.version, saved.failures + 1, false);
          this.set({ phase: "error", version: saved.version, problem: "install" });
        }
      } else fs.rmSync(this.journalPath(), { force: true });
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }

  start() {
    if (this.started) return;
    this.started = true;
    void this.initialize().then(() => this.startBackgroundChecks());
  }

  private startBackgroundChecks() {
    if (!this.started || !this.updater || this.timer || this.status.mode === "manual") return;
    const schedule = () => {
      this.timer = setTimeout(() => { void this.check(); schedule(); }, fourHours * (0.9 + Math.random() * 0.2));
      this.timer.unref();
    };
    schedule();
    // Leave an unsuccessful installation visible in About at startup.
    if (this.status.phase !== "error") void this.check();
  }

  wake() {
    if (!this.started || !this.updater || this.status.mode === "manual" || this.inFlight || this.wakeTimer) return;
    this.wakeTimer = setTimeout(() => { this.wakeTimer = undefined; void this.check(); },
      Math.max(2000, this.lastCheck + 60_000 - Date.now()));
    this.wakeTimer.unref();
  }

  private clearTimers() {
    clearTimeout(this.timer);
    clearTimeout(this.wakeTimer);
    this.timer = undefined;
    this.wakeTimer = undefined;
  }

  stop() { this.started = false; this.clearTimers(); }

  async openReleases() {
    await this.initialize();
    await shell.openExternal("https://github.com/" + (this.installation.repository || "tungstn-hq/tungstn-desktop") + "/releases");
  }

  check(manual = false): Promise<void> {
    if (!manual && this.status.mode === "manual") return Promise.resolve();
    if (this.inFlight) {
      const { request, done } = this.inFlight;
      if (request.controller.signal.aborted) return done.then(() => this.check(manual));
      if (manual) request.manual = true;
      return done;
    }
    const request: UpdateCheck = { manual, controller: new AbortController() };
    const done = this.runCheck(request).catch(() => {
      if (!request.controller.signal.aborted) this.set({ phase: "error", problem: "download" });
    }).finally(() => { this.inFlight = undefined; });
    this.inFlight = { request, done };
    return done;
  }

  private async runCheck(request: UpdateCheck) {
    await this.initialize();
    const { signal } = request.controller;
    if (!this.updater || this.file || this.status.phase === "installing" || signal.aborted
      || (!request.manual && this.status.mode === "manual")) return;
    this.lastCheck = Date.now();
    this.set({ phase: "checking" });
    try {
      const result = await this.updater.checkForUpdates();
      if (signal.aborted) return;
      if (!result?.isUpdateAvailable || compareVersions(result.updateInfo.version, app.getVersion()) <= 0) {
        this.set({ phase: "current" }); return;
      }
      const version = result.updateInfo.version;
      if (this.installation.release?.windowsScope === "user" && result.updateInfo.files[0].isAdminRightsRequired) {
        this.set({ phase: "unavailable", version, guidance: "administrator" });
        return;
      }
      if (request.manual || this.attempts?.version !== version) this.record(version, 0, false);
      this.set({ phase: "downloading", version, percent: 0 });
      const cancelDownload = () => result.cancellationToken?.cancel();
      signal.addEventListener("abort", cancelDownload, { once: true });
      let file: string;
      try { [file] = await this.updater.downloadUpdate(result.cancellationToken); }
      finally { signal.removeEventListener("abort", cancelDownload); }
      if (signal.aborted) return;
      await this.verify(file, result.updateInfo);
      if (signal.aborted) return;
      this.file = { path: file, info: result.updateInfo };
      this.set({ phase: "ready", version });
    } catch {
      if (signal.aborted) return;
      const version = request.candidate;
      if (version && (request.manual || this.attempts?.version !== version || this.attempts.failures < 2)) this.record(version, (this.attempts?.version === version ? this.attempts.failures : 0) + 1, false);
      this.set({ phase: "error", version, problem: (this.attempts?.failures ?? 0) >= 2 ? "paused" : "download" });
    }
  }

  private async verify(file: string, info: UpdateInfo) {
    try { await verifyPackage(file, info.files[0]); }
    catch (error) {
      // v6 trusts existence for the current process' cached download. Evict the rejected bytes so Retry fetches a fresh copy.
      await fs.promises.rm(file, { force: true });
      throw error;
    }
    if (this.updater instanceof NsisUpdater && this.installation.release?.signingMode === "authenticode") {
      const publisher = this.installation.release?.publisher;
      if (!publisher || await this.updater.verifyUpdateCodeSignature([publisher], file) !== null) throw new Error("Publisher mismatch");
    }
  }

  get canInstallOnQuit() {
    return this.status.mode === "automatic" && this.status.phase === "ready" && this.installation.release?.quitInstall === true
      && !this.file?.info.files[0].isAdminRightsRequired;
  }

  async handoff(restart: boolean, checkIntent: () => void): Promise<() => void> {
    const file = this.file;
    const release = this.installation.release;
    if (!file || !release || this.status.phase !== "ready") throw new Error("Update unavailable");
    if (!restart && !this.canInstallOnQuit) throw new Error("Update requires an explicit restart");
    const version = file.info.version;
    this.set({ phase: "installing", version });
    const failures = this.attempts?.version === version ? this.attempts.failures : 0;
    try {
      await this.verify(file.path, file.info);
      checkIntent();
      this.record(version, failures, true);
      if (release.platform === "linux") {
        await installAppImage(file.path, release.location, file.info.files[0], checkIntent);
        if (restart) await relaunchAppImageOnExit(release.location);
        return () => app.quit();
      }
      if (release.platform === "darwin") {
        if (release.signingMode === "adhoc") {
          const staged = await stageMacAppBundle(
            file.path,
            release.location,
            file.info.files[0],
            version,
            app.getVersion(),
            checkIntent,
          );
          try {
            await launchMacAppSwapOnExit({
              pid: process.pid,
              installedApp: release.location,
              stagedApp: staged.stagedApp,
              stagingDir: staged.stagingDir,
              restart,
            });
          } catch (error) {
            try {
              await removeMacStagingDir(staged.stagingDir);
            } catch (cleanupError) {
              console.warn(
                `[desktop-updates] Failed to clean up macOS update staging directory: ${formatSanitizedError(cleanupError)}`,
              );
            }
            throw error;
          }
          return () => app.quit();
        }
        await stageMacUpdate();
        return () => { if (restart) squirrel.quitAndInstall(); else app.quit(); };
      }
      const scope = release.windowsScope;
      const { size, sha512 } = file.info.files[0];
      if (release.signingMode === "ed25519") {
        if (scope !== "user" || file.info.files[0].isAdminRightsRequired) {
          throw new Error("This update requires the standalone installer");
        }
        const request = { file: file.path, sha512, size, restart };
        await windowsHelper("install-user-update", [Buffer.from(JSON.stringify(request)).toString("base64")]);
        return () => app.quit();
      }
      if (!scope || !release.publisher || (scope === "user" && file.info.files[0].isAdminRightsRequired)) {
        throw new Error("This update requires the standalone installer");
      }
      const request = { file: file.path, sha512, size, publisher: release.publisher, restart };
      await windowsHelper(scope === "machine" ? "request-machine-update" : "install-user-update",
        [Buffer.from(JSON.stringify(request)).toString("base64")]);
      return () => app.quit();
    } catch (error) {
      console.error(
        `[desktop-updates] Update handoff failed (platform=${release.platform}; mode=${release.signingMode}; version=${version}): ${formatSanitizedError(error)}`,
      );
      this.file = undefined;
      this.set({ phase: "error", version, problem: "install" });
      this.record(version, failures + 1, false);
      throw error;
    }
  }
}
