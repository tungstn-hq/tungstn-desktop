import { spawn, type ChildProcess } from "child_process";
import fs from "fs";
import { randomUUID } from "crypto";
import type { CoreCommandId } from "./core-command-ids";
import { sidecarResponseResult } from "./core-invoke-error";
import { parseShutdownReport, type SidecarShutdownReport, type SidecarStopReason, type SidecarStopResult } from "./sidecar-shutdown";
import { parseStartupErrorReport, type SidecarStartupErrorReport, type SidecarStartupFailure } from "./sidecar-startup";

export type SidecarCommandId =
  | CoreCommandId
  | "fetch_media_range"
  | "fetch_emoticon_media"
  | "fetch_emoticon_thumbnail"
  | "fetch_remote_animated_image"
  | "read_cached_emoji"
  | "read_cached_soundboard_audio"
  | "get_native_screen_audio_candidates"
  | "start_media_download"
  | "list_resumable_media_downloads"
  | "discard_resumable_media_download"
  | "purge_account_download_partials"
  | "upload_attachment_file"
  | "prepare_attachment_file"
  | "upload_power_level_tag_icon_file"
  | "set_avatar_file"
  | "set_room_avatar_file"
  | "set_space_avatar_file"
  | "set_space_banner_file"
  | "set_profile_banner_file"
  | "set_member_card_background_file"
  | "create_room_emoticon_pack_file"
  | "update_room_emoticon_pack_file"
  | "create_room_emoticon_file"
  | "update_room_emoticon_file"
  | "create_account_emoticon_pack_file"
  | "update_account_emoticon_pack_file"
  | "create_account_emoticon_file"
  | "update_account_emoticon_file";

type Resolver = (result: { ok?: unknown; err?: unknown }) => void;

interface SidecarServiceOptions {
  onPidChanged?: (pid: number) => void;
  getBootstrapFrame?: () => Buffer | null;
  cleanupSidecarPath?: (sidecarPath: string) => void;
  getEnvironment?: () => NodeJS.ProcessEnv;
  getSidecarPath: () => string;
  getWatchPath: () => string;
  isDev: boolean;
  onCoreEvent: (payload: unknown) => void;
  onRestart: () => void;
  onStopping?: () => void;
  onStopDelay?: (reason: SidecarStopReason, signal: AbortSignal) => Promise<"wait" | "force">;
  onStopped?: (result: SidecarStopResult, reason: SidecarStopReason) => Promise<void>;
}

// 64 MiB image uploads fit after base64 encoding and JSON framing.
const MAX_SIDECAR_FRAME_BYTES = 96 * 1024 * 1024;
const SIDECAR_MAX_CRASH_RESTART_ATTEMPTS = 5;
const SIDECAR_CRASH_RESTART_BASE_DELAY_MS = 500;
const SIDECAR_CRASH_RESTART_MAX_DELAY_MS = 10_000;
const SIDECAR_STABLE_RESET_MS = 30_000;
const DEV_ALLOWED_TUNGSTN_ENV_KEYS = new Set([
  "TUNGSTN_VAAPI_VPP",
  "TUNGSTN_MACOS_ENCODER",
]);

/**
 * Builds the sidecar child-process environment by scrubbing ambient `TUNGSTN_*`
 * overrides (and `RUST_LOG` in production) before applying authoritative values
 * supplied by the Electron main process.
 */
export function buildSidecarEnvironment(
  parentEnv: NodeJS.ProcessEnv,
  overrides: NodeJS.ProcessEnv | undefined,
  isDev: boolean,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(parentEnv)) {
    if (/^tungstn_/i.test(key)) {
      if (!isDev || !DEV_ALLOWED_TUNGSTN_ENV_KEYS.has(key.toUpperCase())) {
        continue;
      }
    }
    if (!isDev && /^rust_log$/i.test(key)) {
      continue;
    }
    env[key] = value;
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
  }
  return env;
}

export class SidecarService {
  private crashRestartAttempts = 0;
  private crashRestartTimer: NodeJS.Timeout | null = null;
  private pending = new Map<string, Resolver>();
  private attachmentRequests = new Map<string, string>();
  private restartTimer: NodeJS.Timeout | null = null;
  private restarting = false;
  private sidecar: ChildProcess | null = null;
  private stableTimer: NodeJS.Timeout | null = null;
  private quitting = false;
  private retiring: ChildProcess | null = null;
  private stopping: Promise<void> | null = null;
  private report: SidecarShutdownReport | null = null;
  private reportSeen = false;
  private pendingReview: { result: SidecarStopResult; reason: SidecarStopReason } | null = null;
  private childCloseInfo: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | null = null;
  private childAlreadyClosed = false;
  private crashRestartSuppressed = false;
  private ready = false;
  private startupErrorReport: SidecarStartupErrorReport | null = null;
  private startupErrorSeen = false;
  private lastSpawnErrorCode: string | undefined;
  private lastExit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private startupFailure: SidecarStartupFailure | null = null;

  constructor(private readonly options: SidecarServiceOptions) {}

  start(): void {
    if (this.quitting || this.sidecar || this.stopping || this.pendingReview) return;
    const binPath = this.options.getSidecarPath();
    const bootstrap = this.options.getBootstrapFrame?.();
    if (bootstrap === null) return;

    this.crashRestartSuppressed = false;
    this.ready = false;
    this.startupErrorReport = null;
    this.startupErrorSeen = false;
    this.lastSpawnErrorCode = undefined;
    this.lastExit = null;
    this.startupFailure = null;
    this.childAlreadyClosed = false;

    const child = spawn(binPath, [], {
      // stdin writable, stdout readable, stderr inherited (logs to terminal)
      env: buildSidecarEnvironment(
        process.env,
        this.options.getEnvironment?.(),
        this.options.isDev,
      ),
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true,
    });
    let resolveChildClosed!: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
    const childCloseInfo = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      resolveChildClosed = resolve;
    });
    this.childCloseInfo = childCloseInfo;
    this.sidecar = child;
    this.options.onPidChanged?.(child.pid ?? 0);
    child.stdin!.on("error", () => {});
    if (bootstrap) child.stdin!.write(bootstrap, () => bootstrap.fill(0));
    this.markStarted();

    child.on("error", (err) => {
      if (this.sidecar !== child) return;
      if (this.retiring === child) return;
      this.lastSpawnErrorCode = (err as NodeJS.ErrnoException).code;
      console.error("[sidecar] Failed to start:", err.message);
      console.error("[sidecar] Expected binary at:", binPath);
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        console.error(
          "[sidecar] Run `cargo build -p tungstn-node` in the workspace root first.",
        );
      }
      this.recoverAfterCrash();
    });

    child.on("exit", (code, signal) => {
      console.log(`[sidecar] Exited (code=${code}, signal=${signal})`);
      if (this.sidecar !== child) return;
      if (this.retiring === child) return;
      this.lastExit = { code, signal };
      this.recoverAfterCrash();
    });

    child.on("close", (code, signal) => {
      if ((this.sidecar === child || this.retiring === child) && pendingBytes) {
        this.report = null;
        this.startupErrorReport = null;
      }
      if (this.sidecar === child || this.retiring === child) {
        this.childAlreadyClosed = true;
        const exitCode = code ?? this.lastExit?.code ?? null;
        const exitSignal = signal ?? this.lastExit?.signal ?? null;
        if (
          !this.ready
          && (
            this.startupErrorReport !== null
            || (exitCode !== null && exitCode !== 0)
            || exitSignal !== null
            || this.lastSpawnErrorCode !== undefined
          )
        ) {
          this.startupFailure = {
            report: this.startupErrorReport,
            exitCode,
            signal: exitSignal,
            ...(this.lastSpawnErrorCode ? { spawnErrorCode: this.lastSpawnErrorCode } : {}),
          };
        }
      }
      resolveChildClosed({ code, signal });
      this.options.cleanupSidecarPath?.(binPath);
    });

    let pendingBytes = 0;
    let parts: string[] = [];
    let invalid = false;
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      if (this.sidecar !== child || invalid) return;
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf("\n", start);
        const part = chunk.slice(start, end < 0 ? chunk.length : end);
        pendingBytes += Buffer.byteLength(part);
        if (pendingBytes > MAX_SIDECAR_FRAME_BYTES) {
          invalid = true;
          parts = [];
          this.rejectPending("Sidecar response exceeds size limit");
          child.kill();
          return;
        }
        if (part) parts.push(part);
        if (end < 0) break;
        const line = parts.join("");
        parts = [];
        pendingBytes = 0;
        if (line.trim()) this.handleLine(line);
        start = end + 1;
      }
    });
  }

  invoke(command: SidecarCommandId, args: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.retiring || this.quitting || !this.sidecar?.stdin?.writable) {
        reject(new Error("Sidecar not running"));
        return;
      }
      const id = randomUUID();
      const line = JSON.stringify({ id, command, args });
      if (Buffer.byteLength(line) > MAX_SIDECAR_FRAME_BYTES) {
        reject(new Error("Sidecar request exceeds size limit"));
        return;
      }
      const uploadId = (
        command === "upload_attachment"
        || command === "upload_attachment_file"
        || command === "prepare_attachment_file"
      )
        && args && typeof args === "object" && "uploadId" in args && typeof args.uploadId === "string"
        ? args.uploadId : null;
      if (uploadId) this.attachmentRequests.set(uploadId, id);
      const transfer = [
        "upload_attachment",
        "upload_attachment_file",
        "upload_power_level_tag_icon_file",
        "set_avatar_file",
        "set_room_avatar_file",
        "set_space_avatar_file",
        "set_space_banner_file",
        "set_profile_banner_file",
        "set_member_card_background_file",
        "create_room_emoticon_pack_file",
        "update_room_emoticon_pack_file",
        "create_room_emoticon_file",
        "update_room_emoticon_file",
        "create_account_emoticon_pack_file",
        "update_account_emoticon_pack_file",
        "create_account_emoticon_file",
        "update_account_emoticon_file",
      ].includes(command);
      if (transfer) this.activeTransfers++;
      this.pending.set(id, ({ ok, err }) => {
        if (transfer) this.activeTransfers--;
        if (uploadId && this.attachmentRequests.get(uploadId) === id) {
          this.attachmentRequests.delete(uploadId);
        }
        if (err !== undefined) reject(err);
        else resolve(ok);
      });
      this.sidecar.stdin.write(line + "\n");
    });
  }

  cancelAttachmentUpload(uploadId: string): void {
    const id = this.attachmentRequests.get(uploadId);
    if (!id) return;
    this.sidecar?.stdin?.write(JSON.stringify({ cancel_upload: id }) + "\n");
    const resolve = this.pending.get(id);
    this.pending.delete(id);
    resolve?.({
      err: {
        kind: "Other",
        code: "ImagePreparationCancelled",
        message: "Image preparation was cancelled.",
      },
    });
  }

  cancelMediaDownload(downloadId: string): void {
    if (typeof downloadId !== "string" || !downloadId) return;
    if (!this.sidecar?.stdin?.writable) return;
    this.sidecar.stdin.write(JSON.stringify({ cancel_download: downloadId }) + "\n");
  }

  get hasActiveTransfers() { return this.activeTransfers > 0; }
  private activeTransfers = 0;

  async waitForStartupFailure(): Promise<SidecarStartupFailure | null> {
    const healthy = Boolean(
      this.sidecar
      && !this.retiring
      && !this.stopping
      && this.sidecar.stdin?.writable
      && this.sidecar.exitCode == null
      && this.sidecar.signalCode == null,
    );
    if (healthy) {
      return null;
    }
    this.crashRestartSuppressed = true;
    this.clearCrashRestartTimer();
    if (this.stopping) {
      try {
        await this.stopping;
      } catch {
        // Shutdown review failures are retained by reviewPending().
      }
    } else if (this.childCloseInfo) {
      await this.childCloseInfo;
      if (this.stopping) {
        try {
          await this.stopping;
        } catch {
          // Shutdown review failures are retained by reviewPending().
        }
      }
    }
    this.clearCrashRestartTimer();
    return this.startupFailure;
  }

  async resumeAfterQuitFailure(): Promise<void> {
    await this.reviewPending();
    this.quitting = false;
    this.start();
    this.watchBinary();
  }

  setQuitting(): void {
    this.quitting = true;
  }

  watchBinary(): void {
    if (!this.options.isDev) return;
    fs.watchFile(this.options.getWatchPath(), { interval: 500 }, (curr, prev) => {
      if (curr.mtime <= prev.mtime) return;
      if (this.restartTimer) clearTimeout(this.restartTimer);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        void this.restart().catch(() => console.warn("[sidecar] Restart paused until shutdown result review succeeds"));
      }, 750);
    });
  }

  dispose(): Promise<void> {
    this.quitting = true;
    fs.unwatchFile(this.options.getWatchPath());
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.clearCrashRestartTimer();
    this.clearStableTimer();
    return this.stop("quit");
  }

  private stop(reason: SidecarStopReason): Promise<void> {
    if (this.stopping) return this.stopping;
    const child = this.sidecar;
    if (!child) {
      if (!this.pendingReview) return Promise.resolve();
      this.stopping = this.reviewPending().finally(() => { this.stopping = null; });
      return this.stopping;
    }
    this.retiring = child;
    this.options.onPidChanged?.(0);
    this.report = null;
    this.reportSeen = false;
    this.rejectPending("Sidecar stopping");
    this.clearCrashRestartTimer();
    this.clearStableTimer();
    this.options.onStopping?.();
    const stopped = this.stopChild(child, reason);
    this.stopping = stopped.finally(() => { this.stopping = null; });
    return this.stopping;
  }

  private async stopChild(child: ChildProcess, reason: SidecarStopReason): Promise<void> {
    let closed = this.childAlreadyClosed;
    let forced = false;
    const controller = new AbortController();
    if (closed) controller.abort();
    const completion = (this.childCloseInfo ?? new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("close", (code, signal) => resolve({ code, signal }));
    })).then((info) => {
      closed = true;
      controller.abort();
      return info;
    });
    // EOF quiesces node request producers and drains credential cleanup. No
    // elapsed deadline is authority to kill a possible token exchange.
    if (child.stdin?.writable) child.stdin.end();
    while (!closed) {
      let timer: NodeJS.Timeout | undefined;
      const delay = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 3000); });
      const exited = await Promise.race([completion, delay]);
      clearTimeout(timer);
      if (exited || closed) break;
      const decision = Promise.resolve().then(() => this.options.onStopDelay?.(this.quitting ? "quit" : reason, controller.signal) ?? "wait")
        .catch(() => "wait" as const);
      const action = await Promise.race([completion, decision]);
      if (closed) break;
      if (action === "force") {
        forced = true;
        child.kill("SIGKILL");
        break;
      }
    }
    const { code, signal } = await completion;
    const result = { report: code === 0 && !signal && !forced ? this.report : null, forced };
    // Keep the retiring generation installed through stdout close, then review
    // its result before any replacement or final Electron exit can proceed.
    this.sidecar = null;
    this.pendingReview = { result, reason: this.quitting ? "quit" : reason };
    try { await this.reviewPending(); }
    finally { this.retiring = null; }
  }

  private async reviewPending(): Promise<void> {
    if (!this.pendingReview) return;
    const { result, reason } = this.pendingReview;
    await this.options.onStopped?.(result, reason);
    this.pendingReview = null;
  }

  private clearCrashRestartTimer(): void {
    if (!this.crashRestartTimer) return;
    clearTimeout(this.crashRestartTimer);
    this.crashRestartTimer = null;
  }

  private clearStableTimer(): void {
    if (!this.stableTimer) return;
    clearTimeout(this.stableTimer);
    this.stableTimer = null;
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      console.warn("[sidecar] Unparseable response", { length: line.length });
      return;
    }

    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    if (msg["type"] === "startup_error") {
      this.startupErrorReport = this.startupErrorSeen ? null : parseStartupErrorReport(msg);
      this.startupErrorSeen = true;
      return;
    }
    if (this.retiring) {
      if (msg["type"] === "shutdown") {
        this.report = this.reportSeen ? null : parseShutdownReport(msg);
        this.reportSeen = true;
      }
      return;
    }
    if (msg["type"] === "event") {
      // Native CommandRequested events are dispatched by the renderer from this
      // core-event route. Mirroring them to app-command would execute them twice.
      this.options.onCoreEvent(msg["payload"]);
    } else if (msg["type"] === "response" && typeof msg["id"] === "string") {
      this.ready = true;
      const resolver = this.pending.get(msg["id"]);
      if (resolver) {
        this.pending.delete(msg["id"]);
        resolver(sidecarResponseResult(msg));
      }
    }
  }

  private markStarted(): void {
    this.clearCrashRestartTimer();
    this.clearStableTimer();
    this.stableTimer = setTimeout(() => {
      this.crashRestartAttempts = 0;
      this.stableTimer = null;
    }, SIDECAR_STABLE_RESET_MS);
  }

  private rejectPending(message: string): void {
    for (const [id, resolve] of this.pending) {
      resolve({ err: message });
      this.pending.delete(id);
    }
  }

  private async restart(): Promise<void> {
    if (this.quitting || this.restarting) return;
    this.restarting = true;
    console.log("[sidecar] Binary changed — restarting…");
    try {
      await this.stop("restart");
    } finally {
      this.restarting = false;
    }
    if (this.quitting) return;
    this.start();
    this.options.onRestart();
  }

  private scheduleCrashRestart(): void {
    if (this.quitting || this.restarting || this.crashRestartTimer || this.crashRestartSuppressed) return;

    this.crashRestartAttempts += 1;
    if (this.crashRestartAttempts > SIDECAR_MAX_CRASH_RESTART_ATTEMPTS) {
      console.error(
        `[sidecar] Restart limit reached (${SIDECAR_MAX_CRASH_RESTART_ATTEMPTS}); leaving sidecar stopped.`,
      );
      return;
    }

    const delay = Math.min(
      SIDECAR_CRASH_RESTART_BASE_DELAY_MS *
        2 ** (this.crashRestartAttempts - 1),
      SIDECAR_CRASH_RESTART_MAX_DELAY_MS,
    );
    console.warn(
      `[sidecar] Restarting in ${delay}ms (attempt ${this.crashRestartAttempts}/${SIDECAR_MAX_CRASH_RESTART_ATTEMPTS})`,
    );

    this.crashRestartTimer = setTimeout(() => {
      this.crashRestartTimer = null;
      if (this.quitting || this.restarting) return;
      this.start();
      this.options.onRestart();
    }, delay);
  }

  private recoverAfterCrash(): void {
    // `exit` precedes stdout `close`. Keep the exact child installed and mark
    // cleanup unknown through the same review gate before crash recovery.
    void this.stop("restart").then(() => this.scheduleCrashRestart())
      .catch(() => console.warn("[sidecar] Crash recovery paused until shutdown result review succeeds"));
  }
}
