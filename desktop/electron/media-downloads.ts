import { createHash, randomUUID } from "crypto";
import {
  app,
  dialog,
  ipcMain,
  nativeImage,
  protocol,
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type NativeImage,
} from "electron";
import fs from "fs";
import path from "path";
import { writeClipboardFileReference } from "./clipboard-file";
import { writeSanitizedClipboardImage } from "./clipboard-image";
import { downloadKeyClientId } from "./download-key";
import {
  downloadFilenameExtension,
  sanitizeDownloadFilename,
} from "./download-filename";
import {
  registerAllowedIpcHandler,
  registerAllowedIpcListener,
} from "./ipc-allowlist";
import { MEDIA_DOWNLOAD_SCHEME } from "./media-download-constants";
import {
  clearAccountDownloads,
  downloadGeneration,
  getMediaDownloadStatus,
  getVerifiedCachedMediaDownloadForDrag,
  invalidateMediaDownloadRecord,
  isValidMediaDownloadKey,
  isValidMediaDownloadSha256,
  isValidSha256MediaDownloadKey,
  mediaDownloadContentType,
  mediaDownloadPreviewUrl,
  openMediaDownload,
  openRegularFileReadOnly,
  openVerifiedMediaDownload,
  pruneAbandonedDownloadWrites,
  readMediaDownload,
  recordCompletedMediaDownload,
  warmVerifiedMediaDownloadFingerprint,
} from "./media-download-registry";
import {
  fileHandleStreamBody,
  mediaResponse,
  parseMediaRangeHeader,
} from "./media-protocol-utils";
import { isMxcUrl } from "./mxc-uri";
import {
  MAX_CLIPBOARD_IMAGE_BYTES,
  REMOTE_IMAGE_ERROR_MESSAGES,
  RemoteImageError,
  type ClipboardImageResult,
} from "./remote-image-contract";
import type {
  ActiveMediaDownloadInfo,
  MediaDownloadCopyFileResult,
  MediaDownloadDiscardResult,
  MediaDownloadErrorCode,
  MediaDownloadFinishedEvent,
  MediaDownloadPhase,
  MediaDownloadProgressEvent,
  MediaDownloadStartResult,
  ResumableMediaDownloadInfo,
} from "./preload-api";
import {
  isTrustedAppFrame,
  isTrustedProtocolRequest,
  type AppDocumentPolicy,
} from "./security";

export { MEDIA_DOWNLOAD_SCHEME } from "./media-download-constants";

const MAX_SOURCE_JSON_BYTES = 16 * 1024;
const MAX_COLLISION_RETRIES = 1000;
const COPY_CHUNK_BYTES = 64 * 1024;
const SAVING_PROGRESS_THROTTLE_MS = 100;
export const FREE_DISK_RESERVE_BYTES = 1024n * 1024n * 1024n;

// Guaranteed non-empty 16x16 PNG document icon required by Electron webContents.startDrag.
const DRAG_ICON_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAANUlEQVQ4y2NgoBYICop+RggTNODLl684MUyeYgNwGkKMAXi9Q8gAdMNGDRg1AKcBpGCq5WIAMK4H5ZhEA5YAAAAASUVORK5CYII=";

interface PublishedDownloadTarget {
  publishedPath: string;
  expectedStats: fs.BigIntStats | null;
}

const STAGED_FILENAME_RE = /^[a-f0-9-]{36}\.verified$/;
const RESUME_KEY_RE = /^[a-f0-9]{64}$/;
const ABANDONED_RESUMABLE_TMP_RE = /^resumable-downloads\.json\.[0-9a-f-]{36}$/;

export function mediaDownloadResumeKey(mediaKey: string): string {
  return createHash("sha256").update(mediaKey, "utf8").digest("hex");
}

function getResumableDownloadIndexPath(): string {
  return path.join(app.getPath("userData"), "account-storage", "resumable-downloads.json");
}

export async function pruneAbandonedResumableDownloadWrites(): Promise<void> {
  const directory = path.dirname(getResumableDownloadIndexPath());
  let names: string[];
  try {
    names = await fs.promises.readdir(directory);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  for (const name of names) {
    if (ABANDONED_RESUMABLE_TMP_RE.test(name)) {
      await fs.promises.rm(path.join(directory, name), { force: true });
    }
  }
}

interface ResumableDownloadIndexEntry {
  clientId: string;
  mediaKey: string;
  filename: string;
}

interface SidecarResumableMediaDownload {
  resumeKey: string;
  bytesReceived: number;
  totalBytes: number | null;
  updatedAtMs: number;
}

export type MediaDownloadSidecarCommand =
  | "start_media_download"
  | "list_resumable_media_downloads"
  | "discard_resumable_media_download"
  | "purge_account_download_partials";

export type MediaDownloadSidecarArgs =
  | {
      downloadId: string;
      clientId: string;
      sourceJson: string;
      resumeKey?: string;
      discardPartial?: boolean;
    }
  | { clientId: string }
  | { clientId: string; resumeKey: string };

const HARDLINK_FALLBACK_ERRCODES = new Set([
  "EXDEV",
  "EOPNOTSUPP",
  "ENOTSUP",
  "EPERM",
  "EACCES",
  "EINVAL",
  "EMLINK",
]);

const SIDECAR_PHASES = new Set<MediaDownloadPhase>([
  "queued",
  "connecting",
  "downloading",
  "verifying",
]);

const SIDECAR_ERROR_CODES = new Set<MediaDownloadErrorCode>([
  "invalid_source",
  "not_found",
  "forbidden",
  "session_invalidated",
  "rate_limited",
  "too_large",
  "stalled",
  "network",
  "integrity_mismatch",
  "unsupported_encryption",
  "disk_full",
  "cancelled",
  "too_many_concurrent_downloads",
  "internal",
  "sidecar_restarted",
  "publish_failed",
]);

export interface PublishFsOps {
  link: (existingPath: string, newPath: string) => Promise<void>;
  lstat: (targetPath: string) => Promise<fs.BigIntStats>;
  mkdir: (dirPath: string) => Promise<void>;
  openExclusiveWrite: (filePath: string) => Promise<fs.promises.FileHandle>;
  openReadOnly: (
    filePath: string,
    platform: NodeJS.Platform,
  ) => Promise<{ handle: fs.promises.FileHandle; stats: fs.BigIntStats }>;
  realpath: (targetPath: string) => Promise<string>;
  rename: (oldPath: string, newPath: string) => Promise<void>;
  statfs: (dirPath: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;
  unlink: (filePath: string) => Promise<void>;
}

const EXCLUSIVE_WRITE_FLAGS =
  fs.constants.O_WRONLY
  | fs.constants.O_CREAT
  | fs.constants.O_EXCL
  | (fs.constants.O_NOFOLLOW ?? 0)
  | (fs.constants.O_NONBLOCK ?? 0);

const defaultPublishFsOps: PublishFsOps = {
  link: (existingPath, newPath) => fs.promises.link(existingPath, newPath),
  lstat: (targetPath) => fs.promises.lstat(targetPath, { bigint: true }),
  mkdir: async (dirPath) => {
    await fs.promises.mkdir(dirPath, { recursive: true });
  },
  openExclusiveWrite: (filePath) =>
    fs.promises.open(filePath, EXCLUSIVE_WRITE_FLAGS, 0o600),
  openReadOnly: (filePath, platform) => openRegularFileReadOnly(filePath, platform),
  realpath: (targetPath) => fs.promises.realpath(targetPath),
  rename: (oldPath, newPath) => fs.promises.rename(oldPath, newPath),
  statfs: (dirPath) => fs.promises.statfs(dirPath, { bigint: true }),
  unlink: (filePath) => fs.promises.unlink(filePath),
};

export interface MediaDownloadServiceOptions {
  getMainWindow: () => BrowserWindow | null;
  assertMayWrite?: (owner: string) => void;
  isTrustedIpcSender: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean;
  policy?: AppDocumentPolicy;
  invokeSidecar?: (
    command: MediaDownloadSidecarCommand,
    args: MediaDownloadSidecarArgs,
  ) => Promise<unknown>;
  cancelSidecarDownload?: (downloadId: string) => void;
  getStagingDir?: () => string;
  getDownloadsDir?: () => string;
  platform?: NodeJS.Platform;
  fsOps?: Partial<PublishFsOps>;
}

interface ActiveDownloadJob {
  downloadId: string;
  clientId: string;
  mediaKey: string;
  filename: string;
  saveAs: boolean;
  savePath: string | null;
  generation: number;
  phase: MediaDownloadPhase;
  bytesReceived: number;
  totalBytes: number | null;
  awaitingDialog: boolean;
  cancelled: boolean;
  sidecarFinished: boolean;
  sidecarStopped: boolean;
  abortController: AbortController;
}

class PublishError extends Error {
  readonly code: MediaDownloadErrorCode;

  constructor(code: MediaDownloadErrorCode, message: string) {
    super(message);
    this.name = "PublishError";
    this.code = code;
  }
}

class PublishCancelledError extends Error {
  constructor() {
    super("Download cancelled");
    this.name = "PublishCancelledError";
  }
}

function getErrnoCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

function isDiskFullErrno(error: unknown): boolean {
  const code = getErrnoCode(error);
  return code === "ENOSPC" || code === "EDQUOT";
}

function buildCollisionCandidate(
  destDir: string,
  filename: string,
  attempt: number,
): string {
  if (attempt === 0) {
    return path.join(destDir, filename);
  }
  const extension = downloadFilenameExtension(filename);
  const stem = extension ? filename.slice(0, filename.length - extension.length) : filename;
  return path.join(destDir, `${stem} (${attempt})${extension}`);
}

function normalizeStartErrorCode(rawCode: unknown): MediaDownloadErrorCode | null {
  if (typeof rawCode !== "string") return null;
  const snake = rawCode
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
  return SIDECAR_ERROR_CODES.has(snake as MediaDownloadErrorCode)
    ? (snake as MediaDownloadErrorCode)
    : null;
}

function classifyStartSidecarError(error: unknown): {
  code: MediaDownloadErrorCode;
  message: string;
} {
  if (typeof error === "string") {
    if (/stopping|not running|exceeds/i.test(error)) {
      return {
        code: "sidecar_restarted",
        message: "Background service restarted.",
      };
    }
    return {
      code: "internal",
      message: "Download failed to start.",
    };
  }
  if (error instanceof Error) {
    if (/Sidecar not running|Sidecar stopping/i.test(error.message)) {
      return {
        code: "sidecar_restarted",
        message: "Background service restarted.",
      };
    }
    return {
      code: "internal",
      message: "Download failed to start.",
    };
  }
  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>;
    if (record.code === "MediaDownloadShuttingDown") {
      return {
        code: "sidecar_restarted",
        message: staticErrorMessageForCode("sidecar_restarted"),
      };
    }
    const normalizedCode = normalizeStartErrorCode(record.code);
    if (normalizedCode) {
      return {
        code: normalizedCode,
        message: staticErrorMessageForCode(normalizedCode),
      };
    }
    if (record.kind === "ClientNotFound") {
      return {
        code: "session_invalidated",
        message: staticErrorMessageForCode("session_invalidated"),
      };
    }
    if (record.kind === "InvalidArguments") {
      return {
        code: "invalid_source",
        message: staticErrorMessageForCode("invalid_source"),
      };
    }
    const normalizedKind = normalizeStartErrorCode(record.kind);
    if (normalizedKind) {
      return {
        code: normalizedKind,
        message: staticErrorMessageForCode(normalizedKind),
      };
    }
  }
  return {
    code: "internal",
    message: "Download failed to start.",
  };
}

function staticErrorMessageForCode(code: MediaDownloadErrorCode): string {
  switch (code) {
    case "invalid_source":
      return "Invalid media download source.";
    case "not_found":
      return "Media file was not found.";
    case "forbidden":
      return "Access to this media file was denied.";
    case "session_invalidated":
      return "Account session is no longer valid.";
    case "rate_limited":
      return "Too many download requests.";
    case "too_large":
      return "Media file exceeds the maximum download size.";
    case "stalled":
      return "Download stalled.";
    case "network":
      return "Network error during download.";
    case "integrity_mismatch":
      return "Downloaded file failed integrity verification.";
    case "unsupported_encryption":
      return "Unsupported encrypted media format.";
    case "disk_full":
      return "Not enough free disk space.";
    case "cancelled":
      return "Download cancelled.";
    case "too_many_concurrent_downloads":
      return "Too many concurrent downloads.";
    case "sidecar_restarted":
      return "Background service restarted.";
    case "publish_failed":
      return "Could not save the downloaded file.";
    default:
      return "Download failed.";
  }
}

export function isInternalMediaDownloadEvent(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const domain = (payload as { domain?: unknown }).domain;
  return domain === "MediaDownloadProgress" || domain === "MediaDownloadFinished";
}

export class MediaDownloadService {
  private readonly getMainWindow: () => BrowserWindow | null;
  private readonly assertMayWrite?: (owner: string) => void;
  private readonly isTrustedIpcSender: (
    event: IpcMainEvent | IpcMainInvokeEvent,
  ) => boolean;
  private readonly policy: AppDocumentPolicy;
  private readonly invokeSidecar?: MediaDownloadServiceOptions["invokeSidecar"];
  private readonly cancelSidecarDownload?: (downloadId: string) => void;
  private readonly getStagingDir: () => string;
  private readonly getDownloadsDir: () => string;
  private readonly platform: NodeJS.Platform;
  private readonly fsOps: PublishFsOps;

  private readonly activeJobs = new Map<string, ActiveDownloadJob>();
  private readonly activeByMediaKey = new Map<string, string>();
  private readonly inflightFinishTasks = new Set<Promise<void>>();
  private readonly resumableIndex = new Map<string, ResumableDownloadIndexEntry>();
  private resumableIndexLoaded = false;
  private resumableIndexQueue: Promise<unknown> = Promise.resolve();
  private cachedDragIcon: NativeImage | null = null;

  constructor(options: MediaDownloadServiceOptions) {
    this.getMainWindow = options.getMainWindow;
    this.isTrustedIpcSender = options.isTrustedIpcSender;
    this.assertMayWrite = options.assertMayWrite;
    this.policy = options.policy ?? { isDev: false };
    this.invokeSidecar = options.invokeSidecar;
    this.cancelSidecarDownload = options.cancelSidecarDownload;
    this.getStagingDir = options.getStagingDir
      ?? (() => path.join(app.getPath("userData"), "download-staging"));
    this.getDownloadsDir = options.getDownloadsDir
      ?? (() => app.getPath("downloads"));
    this.platform = options.platform ?? process.platform;
    this.fsOps = { ...defaultPublishFsOps, ...options.fsOps };
  }

  get activeDownloads(): number {
    return this.activeJobs.size;
  }

  async pruneAbandonedWrites(): Promise<void> {
    await pruneAbandonedDownloadWrites();
    await pruneAbandonedResumableDownloadWrites();
  }

  private async ensureResumableIndexLoaded(): Promise<void> {
    if (this.resumableIndexLoaded) return;
    const filePath = getResumableDownloadIndexPath();
    try {
      const raw = await fs.promises.readFile(filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        for (const [resumeKey, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (!RESUME_KEY_RE.test(resumeKey) || typeof value !== "object" || value === null) {
            continue;
          }
          const entry = value as Partial<ResumableDownloadIndexEntry>;
          if (
            typeof entry.clientId !== "string"
            || !isValidMediaDownloadKey(entry.mediaKey)
            || !isValidSha256MediaDownloadKey(entry.mediaKey)
            || downloadKeyClientId(entry.mediaKey) !== entry.clientId
            || mediaDownloadResumeKey(entry.mediaKey) !== resumeKey
            || typeof entry.filename !== "string"
          ) {
            continue;
          }
          this.resumableIndex.set(resumeKey, {
            clientId: entry.clientId,
            filename: sanitizeDownloadFilename(entry.filename),
            mediaKey: entry.mediaKey,
          });
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[downloads] Resumable index unreadable; starting fresh");
      }
    } finally {
      this.resumableIndexLoaded = true;
    }
  }

  private async writeResumableIndexToDisk(): Promise<void> {
    const filePath = getResumableDownloadIndexPath();
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    await pruneAbandonedResumableDownloadWrites();
    const serialized: Record<string, ResumableDownloadIndexEntry> = {};
    for (const [resumeKey, entry] of this.resumableIndex) {
      serialized[resumeKey] = {
        clientId: entry.clientId,
        filename: sanitizeDownloadFilename(entry.filename),
        mediaKey: entry.mediaKey,
      };
    }
    const temporary = filePath + "." + randomUUID();
    try {
      const file = await fs.promises.open(temporary, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(serialized));
        await file.sync();
      } finally {
        await file.close();
      }
      await fs.promises.rename(temporary, filePath);
      if (process.platform !== "win32") {
        const dir = await fs.promises.open(path.dirname(filePath), "r");
        try {
          await dir.sync();
        } finally {
          await dir.close();
        }
      }
    } finally {
      await fs.promises.rm(temporary, { force: true });
    }
  }

  private enqueueResumableOp<T>(op: () => Promise<T>): Promise<T> {
    const run = this.resumableIndexQueue
      .catch(() => undefined)
      .then(async () => {
        await this.ensureResumableIndexLoaded();
        return op();
      });
    this.resumableIndexQueue = run.catch(() => undefined);
    return run;
  }

  private hasResumableEntry(resumeKey: string): Promise<boolean> {
    return this.enqueueResumableOp(async () => this.resumableIndex.has(resumeKey));
  }

  private recordResumableEntry(
    resumeKey: string,
    entry: ResumableDownloadIndexEntry,
  ): Promise<boolean> {
    return this.enqueueResumableOp(async () => {
      const existed = this.resumableIndex.has(resumeKey);
      this.resumableIndex.set(resumeKey, {
        clientId: entry.clientId,
        filename: sanitizeDownloadFilename(entry.filename),
        mediaKey: entry.mediaKey,
      });
      await this.writeResumableIndexToDisk();
      return existed;
    });
  }

  private removeResumableEntry(resumeKey: string): Promise<void> {
    return this.enqueueResumableOp(async () => {
      if (!this.resumableIndex.delete(resumeKey)) return;
      await this.writeResumableIndexToDisk();
    });
  }

  private removeAccountResumableEntries(clientId: string): Promise<void> {
    return this.enqueueResumableOp(async () => {
      let changed = false;
      for (const [resumeKey, entry] of this.resumableIndex) {
        if (entry.clientId === clientId) {
          this.resumableIndex.delete(resumeKey);
          changed = true;
        }
      }
      if (changed) {
        await this.writeResumableIndexToDisk();
      }
    });
  }

  async waitForPendingPublishes(): Promise<void> {
    while (this.inflightFinishTasks.size > 0) {
      await Promise.allSettled([...this.inflightFinishTasks]);
    }
  }

  cancelAllForShutdown(): void {
    for (const [downloadId, job] of [...this.activeJobs.entries()]) {
      job.cancelled = true;
      job.abortController.abort();
      if (!job.sidecarFinished && !job.awaitingDialog) {
        this.cancelSidecarDownload?.(downloadId);
      }
      this.releaseJob(job);
      this.emitFinished({
        downloadId: job.downloadId,
        filename: job.filename,
        mediaKey: job.mediaKey,
        state: "cancelled",
      });
    }
  }

  handleSidecarStopped(): void {
    for (const job of [...this.activeJobs.values()]) {
      job.sidecarStopped = true;
      job.cancelled = true;
      job.abortController.abort();
      this.releaseJob(job);
      this.emitFinished({
        ...(job.bytesReceived > 0
          ? {
              bytesReceived: job.bytesReceived,
              resumable: true,
              totalBytes: job.totalBytes,
            }
          : {}),
        code: "sidecar_restarted",
        downloadId: job.downloadId,
        filename: job.filename,
        mediaKey: job.mediaKey,
        message: staticErrorMessageForCode("sidecar_restarted"),
        state: "failed",
      });
    }
  }

  async forgetAccount(clientId: string): Promise<void> {
    for (const [downloadId, job] of [...this.activeJobs.entries()]) {
      if (job.clientId !== clientId) continue;
      job.cancelled = true;
      job.abortController.abort();
      if (!job.sidecarFinished && !job.awaitingDialog) {
        this.cancelSidecarDownload?.(downloadId);
      }
      this.releaseJob(job);
      this.emitFinished({
        downloadId: job.downloadId,
        filename: job.filename,
        mediaKey: job.mediaKey,
        state: "cancelled",
      });
    }
    await Promise.all([
      clearAccountDownloads(clientId),
      this.removeAccountResumableEntries(clientId),
      Promise.resolve()
        .then(() => this.invokeSidecar?.("purge_account_download_partials", { clientId }))
        .catch(() => {}),
    ]);
  }

  handleSidecarEvent(payload: unknown): boolean {
    if (typeof payload !== "object" || payload === null) return false;
    const envelope = payload as { domain?: unknown; payload?: unknown };
    if (envelope.domain === "MediaDownloadProgress") {
      this.handleSidecarProgress(envelope.payload);
      return true;
    }
    if (envelope.domain === "MediaDownloadFinished") {
      const task = this.handleSidecarFinished(envelope.payload).catch(() => {
        console.warn("[downloads] Unhandled error finalizing media download");
      });
      this.inflightFinishTasks.add(task);
      void task.finally(() => {
        this.inflightFinishTasks.delete(task);
      });
      return true;
    }
    return false;
  }

  registerIpc(): void {
    const handle = (
      channel: string,
      listener: Parameters<typeof ipcMain.handle>[1],
    ) => {
      registerAllowedIpcHandler((allowedChannel, allowedListener) => {
        ipcMain.handle(allowedChannel, allowedListener);
      }, channel, listener);
    };
    const listen = (
      channel: string,
      listener: Parameters<typeof ipcMain.on>[1],
    ) => {
      registerAllowedIpcListener((allowedChannel, allowedListener) => {
        ipcMain.on(allowedChannel, allowedListener);
      }, channel, listener);
    };
    const assertTrusted = (event: IpcMainEvent | IpcMainInvokeEvent) => {
      if (!this.isTrustedIpcSender(event)) {
        throw new Error("Blocked IPC call from untrusted sender");
      }
    };
    const assertMediaKey = (rawMediaKey: unknown): string => {
      if (!isValidMediaDownloadKey(rawMediaKey)) {
        throw new Error("Invalid media download key");
      }
      this.assertMayWrite?.(downloadKeyClientId(rawMediaKey)!);
      return rawMediaKey;
    };

    handle(
      "media-download-start",
      async (event, rawRequest: unknown): Promise<MediaDownloadStartResult> => {
        assertTrusted(event);
        return this.handleStartRequest(event, rawRequest);
      },
    );

    handle(
      "media-download-cancel",
      (event, rawRequest: unknown): { ok: boolean } => {
        assertTrusted(event);
        return this.handleCancelRequest(rawRequest);
      },
    );

    handle(
      "media-download-active-list",
      (event, rawRequest: unknown): ActiveMediaDownloadInfo[] => {
        assertTrusted(event);
        return this.handleActiveListRequest(rawRequest);
      },
    );

    handle(
      "media-download-resumable-list",
      async (event, rawRequest: unknown): Promise<ResumableMediaDownloadInfo[]> => {
        assertTrusted(event);
        return this.handleResumableListRequest(rawRequest);
      },
    );

    handle(
      "media-download-discard",
      async (event, rawRequest: unknown): Promise<MediaDownloadDiscardResult> => {
        assertTrusted(event);
        return this.handleDiscardRequest(rawRequest);
      },
    );

    handle(
      "media-download-status",
      async (event, rawMediaKey: unknown, rawLegacyMediaKey?: unknown) => {
        assertTrusted(event);
        const mediaKey = assertMediaKey(rawMediaKey);
        let legacyMediaKey: string | null | undefined;
        if (rawLegacyMediaKey !== undefined && rawLegacyMediaKey !== null) {
          if (!isValidMediaDownloadKey(rawLegacyMediaKey)) {
            throw new Error("Invalid legacy media download key");
          }
          if (downloadKeyClientId(rawLegacyMediaKey) !== downloadKeyClientId(mediaKey)) {
            throw new Error("Legacy media download key does not match account");
          }
          legacyMediaKey = rawLegacyMediaKey;
        }
        return getMediaDownloadStatus(mediaKey, legacyMediaKey);
      },
    );

    handle(
      "media-download-open",
      async (event, rawMediaKey: unknown) => {
        assertTrusted(event);
        return openMediaDownload(
          assertMediaKey(rawMediaKey),
          "open",
          this.getMainWindow(),
          this.assertMayWrite,
        );
      },
    );

    handle(
      "media-download-show",
      async (event, rawMediaKey: unknown) => {
        assertTrusted(event);
        return openMediaDownload(
          assertMediaKey(rawMediaKey),
          "show",
          null,
          this.assertMayWrite,
        );
      },
    );

    handle(
      "media-download-read",
      async (event, rawMediaKey: unknown) => {
        assertTrusted(event);
        return readMediaDownload(assertMediaKey(rawMediaKey), {
          platform: this.platform,
        });
      },
    );

    handle(
      "media-download-copy-image",
      async (event, rawRequest: unknown): Promise<ClipboardImageResult> => {
        assertTrusted(event);
        return this.handleCopyImageRequest(rawRequest);
      },
    );

    handle(
      "media-download-copy-file",
      async (event, rawRequest: unknown): Promise<MediaDownloadCopyFileResult> => {
        assertTrusted(event);
        return this.handleCopyFileRequest(rawRequest);
      },
    );

    listen(
      "media-download-start-drag",
      (event, rawRequest: unknown): void => {
        this.handleStartDragRequest(event, rawRequest);
      },
    );
  }

  registerProtocol(): void {
    protocol.handle(MEDIA_DOWNLOAD_SCHEME, async (request) => {
      if (!isTrustedProtocolRequest(request, this.policy, { sameOriginOnly: false })) {
        return mediaResponse("Forbidden", { status: 403 });
      }

      const method = request.method.toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        return mediaResponse("Method not allowed", {
          status: 405,
          headers: { Allow: "GET, HEAD" },
        });
      }

      let mediaKey: string;
      try {
        const parsed = new URL(request.url);
        if (
          parsed.protocol !== `${MEDIA_DOWNLOAD_SCHEME}:`
          || parsed.hostname !== "local"
          || parsed.username !== ""
          || parsed.password !== ""
          || parsed.port !== ""
          || parsed.search !== ""
          || request.url.includes("?")
        ) {
          return mediaResponse("Invalid media download URL", { status: 400 });
        }
        const segments = parsed.pathname.split("/");
        if (!parsed.pathname.startsWith("/") || segments.length !== 2 || !segments[1]) {
          return mediaResponse("Invalid media download URL", { status: 400 });
        }
        mediaKey = decodeURIComponent(segments[1]);
        if (!isValidMediaDownloadKey(mediaKey)) {
          return mediaResponse("Invalid media download key", { status: 400 });
        }
      } catch {
        return mediaResponse("Invalid media download URL", { status: 400 });
      }

      const clientId = downloadKeyClientId(mediaKey)!;
      if (this.assertMayWrite) {
        try {
          this.assertMayWrite(clientId);
        } catch {
          return mediaResponse("Forbidden", { status: 403 });
        }
      }

      let openedHandle: fs.promises.FileHandle | null = null;
      try {
        const verified = await openVerifiedMediaDownload(mediaKey, {
          platform: this.platform,
        });
        if (!verified) {
          return mediaResponse("Media download not found", { status: 404 });
        }
        openedHandle = verified.handle;
        const totalSize = Number(verified.stats.size);
        const contentType = mediaDownloadContentType(verified.record.filename);
        const byteRange = parseMediaRangeHeader(
          request.headers.get("range"),
          totalSize,
        );
        if (byteRange === "invalid") {
          await openedHandle.close().catch(() => {});
          openedHandle = null;
          return mediaResponse("Range not satisfiable", {
            status: 416,
            headers: {
              "Accept-Ranges": "bytes",
              "Cache-Control": "no-store",
              "Content-Range": `bytes */${totalSize}`,
              "Content-Type": contentType,
            },
          });
        }

        const contentLength = byteRange
          ? byteRange.end - byteRange.start + 1
          : totalSize;
        const headers: Record<string, string> = {
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
          "Content-Length": String(contentLength),
          "Content-Type": contentType,
        };
        if (byteRange) {
          headers["Content-Range"] = `bytes ${byteRange.start}-${byteRange.end}/${totalSize}`;
        }

        if (method === "HEAD") {
          await openedHandle.close().catch(() => {});
          openedHandle = null;
          return mediaResponse(null, {
            status: byteRange ? 206 : 200,
            headers,
          });
        }

        const streamHandle = openedHandle;
        openedHandle = null;
        return mediaResponse(
          fileHandleStreamBody(streamHandle, totalSize, byteRange ?? undefined),
          {
            status: byteRange ? 206 : 200,
            headers,
          },
        );
      } catch (error) {
        if (openedHandle) {
          await openedHandle.close().catch(() => {});
        }
        if (this.policy.isDev) {
          console.warn("[downloads] preview fetch failed:", error);
        } else {
          console.warn("[downloads] preview fetch failed");
        }
        return mediaResponse("Media download preview failed", { status: 500 });
      }
    });
  }

  private async handleStartRequest(
    event: IpcMainInvokeEvent,
    rawRequest: unknown,
  ): Promise<MediaDownloadStartResult> {
    if (typeof rawRequest !== "object" || rawRequest === null || Array.isArray(rawRequest)) {
      throw new Error("Invalid media download request");
    }
    const req = rawRequest as Record<string, unknown>;
    const clientId = req.clientId;
    if (typeof clientId !== "string" || clientId.length === 0 || clientId.length > 512) {
      throw new Error("Invalid client id");
    }
    const mediaKey = req.mediaKey;
    if (!isValidMediaDownloadKey(mediaKey) || !isValidSha256MediaDownloadKey(mediaKey)) {
      throw new Error("Invalid media download key");
    }
    if (downloadKeyClientId(mediaKey) !== clientId) {
      throw new Error("Media download key does not match account");
    }
    this.assertMayWrite?.(clientId);

    let sourceJson: string;
    if (typeof req.sourceJson === "string" && req.sourceJson.length > 0) {
      if (Buffer.byteLength(req.sourceJson, "utf8") > MAX_SOURCE_JSON_BYTES) {
        throw new Error("Media download source exceeds size limit");
      }
      sourceJson = req.sourceJson;
    } else if (typeof req.url === "string" && isMxcUrl(req.url)) {
      sourceJson = JSON.stringify(req.url);
      if (Buffer.byteLength(sourceJson, "utf8") > MAX_SOURCE_JSON_BYTES) {
        throw new Error("Media download source exceeds size limit");
      }
    } else {
      throw new Error("Invalid media download source");
    }

    const saveAs = req.saveAs === true;
    const forceRedownload = req.forceRedownload === true;
    const discardPartial = req.discardPartial === true;
    const effectiveDiscardPartial = discardPartial || forceRedownload;
    const filename = sanitizeDownloadFilename(req.filename);
    const resumeKey = mediaDownloadResumeKey(mediaKey);

    const existingId = this.activeByMediaKey.get(mediaKey);
    if (existingId) {
      const existingJob = this.activeJobs.get(existingId);
      if (existingJob) {
        return {
          downloadId: existingJob.downloadId,
          progress: {
            bytesReceived: existingJob.bytesReceived,
            phase: existingJob.phase,
            totalBytes: existingJob.totalBytes,
          },
          state: existingJob.phase,
        };
      }
    }

    const generation = downloadGeneration(clientId);
    const downloadId = randomUUID();
    const job: ActiveDownloadJob = {
      abortController: new AbortController(),
      awaitingDialog: saveAs,
      bytesReceived: 0,
      cancelled: false,
      clientId,
      downloadId,
      filename,
      generation,
      mediaKey,
      phase: "queued",
      saveAs,
      savePath: null,
      sidecarFinished: false,
      sidecarStopped: false,
      totalBytes: null,
    };

    // Reserve mediaKey synchronously before any await (status check, save dialog, or sidecar invoke).
    this.activeByMediaKey.set(mediaKey, downloadId);
    this.activeJobs.set(downloadId, job);

    let cleanupNavListeners: (() => void) | null = null;
    try {
      if (!saveAs && !forceRedownload) {
        const status = await getMediaDownloadStatus(mediaKey);
        if (job.cancelled || job.generation !== downloadGeneration(clientId)) {
          this.releaseJob(job);
          return { state: "cancelled" };
        }
        try {
          this.assertMayWrite?.(clientId);
        } catch {
          this.releaseJob(job);
          return { state: "cancelled" };
        }
        if (status.downloaded) {
          this.releaseJob(job);
          return {
            alreadyDownloaded: true,
            state: "completed",
            status,
          };
        }
      }

      if (saveAs) {
        const parent = this.getMainWindow();
        if (!parent || parent.isDestroyed()) {
          this.releaseJob(job);
          return { state: "cancelled" };
        }
        const cancelOnNav = (
          _navEvent: unknown,
          _url: string,
          _inPlace: boolean,
          isMainFrame: boolean,
        ) => {
          if (isMainFrame) job.cancelled = true;
        };
        const cancelOnDestroy = () => {
          job.cancelled = true;
        };
        event.sender.on?.("did-start-navigation", cancelOnNav);
        event.sender.once?.("destroyed", cancelOnDestroy);
        cleanupNavListeners = () => {
          event.sender.removeListener?.("did-start-navigation", cancelOnNav);
          event.sender.removeListener?.("destroyed", cancelOnDestroy);
        };

        const defaultPath = path.join(this.getDownloadsDir(), filename);
        const selected = await dialog.showSaveDialog(parent, { defaultPath });
        cleanupNavListeners();
        cleanupNavListeners = null;

        if (
          selected.canceled
          || !selected.filePath
          || job.cancelled
          || job.generation !== downloadGeneration(clientId)
          || !this.isTrustedIpcSender(event)
        ) {
          this.releaseJob(job);
          return { state: "cancelled" };
        }

        try {
          this.assertMayWrite?.(clientId);
        } catch {
          this.releaseJob(job);
          return { state: "cancelled" };
        }

        job.savePath = selected.filePath;
        job.filename = sanitizeDownloadFilename(path.basename(selected.filePath) || filename);
        job.awaitingDialog = false;
      }

      if (job.cancelled || job.generation !== downloadGeneration(clientId)) {
        this.releaseJob(job);
        return { state: "cancelled" };
      }
      try {
        this.assertMayWrite?.(clientId);
      } catch {
        this.releaseJob(job);
        return { state: "cancelled" };
      }

      if (!this.invokeSidecar) {
        this.releaseJob(job);
        const hadPriorResumable = !effectiveDiscardPartial
          && (await this.hasResumableEntry(resumeKey).catch(() => false));
        const message = staticErrorMessageForCode("internal");
        this.emitFinished({
          ...(hadPriorResumable ? { resumable: true } : {}),
          code: "internal",
          downloadId,
          filename: job.filename,
          mediaKey,
          message,
          state: "failed",
        });
        return { code: "internal", downloadId, message, state: "failed" };
      }

      const persistResumable = this.recordResumableEntry(resumeKey, {
        clientId,
        filename: job.filename,
        mediaKey,
      }).catch(() => {
        console.warn("[downloads] Resumable index save failed");
        return false;
      });

      try {
        await this.invokeSidecar("start_media_download", {
          clientId,
          discardPartial: effectiveDiscardPartial,
          downloadId,
          resumeKey,
          sourceJson,
        });
      } catch (startError) {
        if (!job.sidecarFinished && !job.sidecarStopped) {
          this.releaseJob(job);
          const hadPriorResumable = !effectiveDiscardPartial && (await persistResumable);
          if (!hadPriorResumable) {
            await this.removeResumableEntry(resumeKey).catch(() => {});
          }
          const classified = classifyStartSidecarError(startError);
          console.warn(`[downloads] Failed to start media download (code=${classified.code})`);
          this.emitFinished({
            ...(hadPriorResumable ? { resumable: true } : {}),
            code: classified.code,
            downloadId,
            filename: job.filename,
            mediaKey,
            message: classified.message,
            state: "failed",
          });
          return {
            code: classified.code,
            downloadId,
            message: classified.message,
            state: "failed",
          };
        }
        throw startError;
      }
      await persistResumable;

      if (job.cancelled && !job.sidecarFinished && !job.sidecarStopped) {
        this.cancelSidecarDownload?.(downloadId);
      }

      return {
        downloadId,
        progress: {
          bytesReceived: job.bytesReceived,
          phase: job.phase,
          totalBytes: job.totalBytes,
        },
        state: job.phase,
      };
    } catch (error) {
      cleanupNavListeners?.();
      if (!job.sidecarFinished && !job.sidecarStopped) {
        this.releaseJob(job);
        const classified = classifyStartSidecarError(error);
        console.warn(`[downloads] Failed to start media download (code=${classified.code})`);
        this.emitFinished({
          code: classified.code,
          downloadId,
          filename: job.filename,
          mediaKey,
          message: classified.message,
          state: "failed",
        });
        return {
          code: classified.code,
          downloadId,
          message: classified.message,
          state: "failed",
        };
      }
      if (job.sidecarStopped) {
        return {
          code: "sidecar_restarted",
          downloadId,
          message: staticErrorMessageForCode("sidecar_restarted"),
          state: "failed",
        };
      }
      return {
        downloadId,
        state: job.cancelled ? "cancelled" : "failed",
      };
    }
  }

  private handleCancelRequest(rawRequest: unknown): { ok: boolean } {
    if (typeof rawRequest !== "object" || rawRequest === null || Array.isArray(rawRequest)) {
      throw new Error("Invalid media download cancel request");
    }
    const req = rawRequest as Record<string, unknown>;
    const clientId = req.clientId;
    const downloadId = req.downloadId;
    if (typeof clientId !== "string" || clientId.length === 0 || clientId.length > 512) {
      throw new Error("Invalid client id");
    }
    if (typeof downloadId !== "string" || downloadId.length === 0 || downloadId.length > 128) {
      throw new Error("Invalid download id");
    }
    this.assertMayWrite?.(clientId);

    const job = this.activeJobs.get(downloadId);
    if (!job || job.clientId !== clientId) {
      return { ok: false };
    }
    job.cancelled = true;
    job.abortController.abort();
    if (!job.sidecarFinished && !job.awaitingDialog) {
      this.cancelSidecarDownload?.(downloadId);
    }
    return { ok: true };
  }

  private async handleCopyImageRequest(
    rawRequest: unknown,
  ): Promise<ClipboardImageResult> {
    if (typeof rawRequest !== "object" || rawRequest === null || Array.isArray(rawRequest)) {
      throw new Error("Invalid media download copy request");
    }
    const req = rawRequest as Record<string, unknown>;
    const clientId = req.clientId;
    if (typeof clientId !== "string" || clientId.length === 0 || clientId.length > 512) {
      throw new Error("Invalid client id");
    }
    const mediaKey = req.mediaKey;
    if (!isValidMediaDownloadKey(mediaKey)) {
      throw new Error("Invalid media download key");
    }
    if (downloadKeyClientId(mediaKey) !== clientId) {
      throw new Error("Media download key does not match account");
    }
    this.assertMayWrite?.(clientId);

    const generation = downloadGeneration(clientId);
    const verified = await openVerifiedMediaDownload(mediaKey, {
      platform: this.platform,
    });
    if (!verified) {
      throw new Error("[missing] Media download not found");
    }

    const { handle, stats } = verified;
    let bytes: Buffer;
    try {
      if (stats.size <= 0n || stats.size > BigInt(MAX_CLIPBOARD_IMAGE_BYTES)) {
        throw new RemoteImageError(
          "input_too_large",
          `[input_too_large] ${REMOTE_IMAGE_ERROR_MESSAGES.input_too_large}`,
        );
      }
      const byteSize = Number(stats.size);
      const buffer = Buffer.alloc(byteSize);
      let offset = 0;
      while (offset < byteSize) {
        const { bytesRead } = await handle.read(buffer, offset, byteSize - offset, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      if (offset !== byteSize) {
        invalidateMediaDownloadRecord(mediaKey);
        throw new Error("[missing] Media download not found");
      }
      const postStats = await handle.stat({ bigint: true });
      if (
        !postStats.isFile()
        || postStats.size !== stats.size
        || postStats.dev !== stats.dev
        || postStats.ino !== stats.ino
        || postStats.mtimeNs !== stats.mtimeNs
        || postStats.ctimeNs !== stats.ctimeNs
      ) {
        invalidateMediaDownloadRecord(mediaKey);
        throw new Error("[missing] Media download not found");
      }
      bytes = buffer;
    } finally {
      await handle.close().catch(() => {});
    }

    if (downloadGeneration(clientId) !== generation) {
      throw new Error("[missing] Media download not found");
    }
    this.assertMayWrite?.(clientId);

    return writeSanitizedClipboardImage(bytes);
  }

  private async handleCopyFileRequest(
    rawRequest: unknown,
  ): Promise<MediaDownloadCopyFileResult> {
    if (typeof rawRequest !== "object" || rawRequest === null || Array.isArray(rawRequest)) {
      throw new Error("Invalid media download copy file request");
    }
    const req = rawRequest as Record<string, unknown>;
    const clientId = req.clientId;
    if (typeof clientId !== "string" || clientId.length === 0 || clientId.length > 512) {
      throw new Error("Invalid client id");
    }
    const mediaKey = req.mediaKey;
    if (!isValidMediaDownloadKey(mediaKey)) {
      throw new Error("Invalid media download key");
    }
    if (downloadKeyClientId(mediaKey) !== clientId) {
      throw new Error("Media download key does not match account");
    }
    this.assertMayWrite?.(clientId);

    const generation = downloadGeneration(clientId);
    const verified = await openVerifiedMediaDownload(mediaKey, {
      platform: this.platform,
    });
    if (!verified) {
      throw new Error("[missing] Media download not found");
    }

    const { handle, record, stats } = verified;
    try {
      if (record.clientId !== clientId) {
        throw new Error("[missing] Media download not found");
      }
      let postStats: fs.BigIntStats;
      let pathStats: fs.BigIntStats;
      try {
        postStats = await handle.stat({ bigint: true });
        pathStats = await fs.promises.lstat(record.path, { bigint: true });
      } catch {
        invalidateMediaDownloadRecord(mediaKey);
        throw new Error("[missing] Media download not found");
      }
      if (
        !postStats.isFile()
        || postStats.size !== stats.size
        || postStats.dev !== stats.dev
        || postStats.ino !== stats.ino
        || postStats.mtimeNs !== stats.mtimeNs
        || postStats.ctimeNs !== stats.ctimeNs
        || pathStats.isSymbolicLink()
        || !pathStats.isFile()
        || pathStats.size !== stats.size
        || pathStats.dev !== stats.dev
        || pathStats.ino !== stats.ino
        || pathStats.mtimeNs !== stats.mtimeNs
        || pathStats.ctimeNs !== stats.ctimeNs
      ) {
        invalidateMediaDownloadRecord(mediaKey);
        throw new Error("[missing] Media download not found");
      }
    } finally {
      await handle.close().catch(() => {});
    }

    if (downloadGeneration(clientId) !== generation) {
      throw new Error("[missing] Media download not found");
    }
    this.assertMayWrite?.(clientId);

    try {
      await writeClipboardFileReference(record.path, this.platform);
    } catch (error) {
      if (
        error instanceof Error
        && error.message.startsWith("[unsupported_platform]")
      ) {
        throw error;
      }
      throw new Error("[clipboard_failed] Could not copy file to clipboard");
    }

    return { ok: true };
  }

  private getDragIcon(): NativeImage | null {
    if (this.cachedDragIcon && !this.cachedDragIcon.isEmpty()) {
      return this.cachedDragIcon;
    }
    const icon = nativeImage.createFromDataURL(DRAG_ICON_DATA_URL);
    if (!icon || icon.isEmpty()) {
      return null;
    }
    this.cachedDragIcon = icon;
    return icon;
  }

  private handleStartDragRequest(event: IpcMainEvent, rawRequest: unknown): void {
    try {
      if (!this.isTrustedIpcSender(event)) {
        return;
      }
      if (typeof rawRequest !== "object" || rawRequest === null || Array.isArray(rawRequest)) {
        return;
      }
      const req = rawRequest as Record<string, unknown>;
      const clientId = req.clientId;
      if (typeof clientId !== "string" || clientId.length === 0 || clientId.length > 512) {
        return;
      }
      const mediaKey = req.mediaKey;
      if (!isValidMediaDownloadKey(mediaKey)) {
        return;
      }
      if (downloadKeyClientId(mediaKey) !== clientId) {
        return;
      }
      if (this.assertMayWrite) {
        try {
          this.assertMayWrite(clientId);
        } catch {
          return;
        }
      }

      const record = getVerifiedCachedMediaDownloadForDrag(mediaKey);
      if (!record || record.clientId !== clientId) {
        return;
      }
      if (event.sender.isDestroyed()) {
        return;
      }
      const icon = this.getDragIcon();
      if (!icon) {
        return;
      }
      event.sender.startDrag({
        file: record.path,
        icon,
      });
    } catch {
      // ipcMain.on handlers must never throw uncaught exceptions.
    }
  }

  private handleActiveListRequest(rawRequest: unknown): ActiveMediaDownloadInfo[] {
    if (typeof rawRequest !== "object" || rawRequest === null || Array.isArray(rawRequest)) {
      throw new Error("Invalid media download active list request");
    }
    const clientId = (rawRequest as Record<string, unknown>).clientId;
    if (typeof clientId !== "string" || clientId.length === 0 || clientId.length > 512) {
      throw new Error("Invalid client id");
    }
    this.assertMayWrite?.(clientId);

    const result: ActiveMediaDownloadInfo[] = [];
    for (const job of this.activeJobs.values()) {
      if (job.clientId !== clientId || job.awaitingDialog) continue;
      result.push({
        bytesReceived: job.bytesReceived,
        cancelling: job.cancelled,
        downloadId: job.downloadId,
        filename: job.filename,
        mediaKey: job.mediaKey,
        phase: job.phase,
        totalBytes: job.totalBytes,
      });
    }
    return result;
  }

  private async handleResumableListRequest(
    rawRequest: unknown,
  ): Promise<ResumableMediaDownloadInfo[]> {
    if (typeof rawRequest !== "object" || rawRequest === null || Array.isArray(rawRequest)) {
      throw new Error("Invalid media download resumable list request");
    }
    const clientId = (rawRequest as Record<string, unknown>).clientId;
    if (typeof clientId !== "string" || clientId.length === 0 || clientId.length > 512) {
      throw new Error("Invalid client id");
    }
    this.assertMayWrite?.(clientId);

    if (!this.invokeSidecar) {
      return [];
    }

    const generation = downloadGeneration(clientId);
    const rawPartials = await this.invokeSidecar("list_resumable_media_downloads", {
      clientId,
    });

    const partials: SidecarResumableMediaDownload[] = [];
    if (Array.isArray(rawPartials)) {
      for (const item of rawPartials) {
        if (typeof item !== "object" || item === null) continue;
        const record = item as Record<string, unknown>;
        const resumeKey = record.resumeKey;
        const bytesReceived = record.bytesReceived;
        const rawTotal = record.totalBytes;
        const updatedAtMs = record.updatedAtMs;
        if (
          typeof resumeKey !== "string"
          || !RESUME_KEY_RE.test(resumeKey)
          || typeof bytesReceived !== "number"
          || !Number.isFinite(bytesReceived)
          || bytesReceived < 0
          || typeof updatedAtMs !== "number"
          || !Number.isFinite(updatedAtMs)
          || updatedAtMs < 0
        ) {
          continue;
        }
        const totalBytes =
          typeof rawTotal === "number" && Number.isFinite(rawTotal) && rawTotal >= 0
            ? rawTotal
            : null;
        partials.push({
          bytesReceived,
          resumeKey,
          totalBytes,
          updatedAtMs,
        });
      }
    }

    return this.enqueueResumableOp(async () => {
      if (downloadGeneration(clientId) !== generation) {
        return [];
      }
      if (this.assertMayWrite) {
        try {
          this.assertMayWrite(clientId);
        } catch {
          return [];
        }
      }

      const returnedKeys = new Set(partials.map((partial) => partial.resumeKey));
      const activeResumeKeys = new Set<string>();
      for (const job of this.activeJobs.values()) {
        if (job.clientId === clientId) {
          activeResumeKeys.add(mediaDownloadResumeKey(job.mediaKey));
        }
      }

      let indexChanged = false;
      for (const [resumeKey, entry] of [...this.resumableIndex.entries()]) {
        if (
          entry.clientId === clientId
          && !returnedKeys.has(resumeKey)
          && !activeResumeKeys.has(resumeKey)
        ) {
          this.resumableIndex.delete(resumeKey);
          indexChanged = true;
        }
      }
      if (indexChanged) {
        await this.writeResumableIndexToDisk();
      }

      const joined: ResumableMediaDownloadInfo[] = [];
      for (const partial of partials) {
        const entry = this.resumableIndex.get(partial.resumeKey);
        if (!entry || entry.clientId !== clientId) continue;
        joined.push({
          bytesReceived: partial.bytesReceived,
          filename: entry.filename,
          mediaKey: entry.mediaKey,
          totalBytes: partial.totalBytes,
          updatedAtMs: partial.updatedAtMs,
        });
      }
      return joined;
    });
  }

  private async handleDiscardRequest(
    rawRequest: unknown,
  ): Promise<MediaDownloadDiscardResult> {
    if (typeof rawRequest !== "object" || rawRequest === null || Array.isArray(rawRequest)) {
      throw new Error("Invalid media download discard request");
    }
    const req = rawRequest as Record<string, unknown>;
    const clientId = req.clientId;
    if (typeof clientId !== "string" || clientId.length === 0 || clientId.length > 512) {
      throw new Error("Invalid client id");
    }
    const mediaKey = req.mediaKey;
    if (!isValidMediaDownloadKey(mediaKey)) {
      throw new Error("Invalid media download key");
    }
    if (downloadKeyClientId(mediaKey) !== clientId) {
      throw new Error("Media download key does not match account");
    }
    this.assertMayWrite?.(clientId);

    const resumeKey = mediaDownloadResumeKey(mediaKey);
    await this.removeResumableEntry(resumeKey);

    if (!this.invokeSidecar) {
      return { ok: false };
    }
    const result = await this.invokeSidecar("discard_resumable_media_download", {
      clientId,
      resumeKey,
    });
    const removed =
      typeof result === "object"
      && result !== null
      && (result as { removed?: unknown }).removed === true;
    return { ok: removed };
  }

  private handleSidecarProgress(rawPayload: unknown): void {
    if (typeof rawPayload !== "object" || rawPayload === null) return;
    const payload = rawPayload as Record<string, unknown>;
    const downloadId = payload.downloadId;
    const clientId = payload.clientId;
    const phase = payload.phase;
    const bytesReceived = payload.bytesReceived;
    const rawTotal = payload.totalBytes;

    if (
      typeof downloadId !== "string"
      || typeof clientId !== "string"
      || typeof phase !== "string"
      || !SIDECAR_PHASES.has(phase as MediaDownloadPhase)
      || typeof bytesReceived !== "number"
      || !Number.isFinite(bytesReceived)
      || bytesReceived < 0
    ) {
      return;
    }

    const totalBytes =
      typeof rawTotal === "number" && Number.isFinite(rawTotal) && rawTotal >= 0
        ? rawTotal
        : null;

    const job = this.activeJobs.get(downloadId);
    if (!job || job.clientId !== clientId || job.sidecarFinished || job.cancelled) {
      return;
    }

    job.phase = phase as MediaDownloadPhase;
    job.bytesReceived = bytesReceived;
    job.totalBytes = totalBytes;

    this.emitProgress({
      bytesReceived,
      downloadId,
      mediaKey: job.mediaKey,
      phase: job.phase,
      totalBytes,
    });
  }

  private async handleSidecarFinished(rawPayload: unknown): Promise<void> {
    if (typeof rawPayload !== "object" || rawPayload === null) return;
    const payload = rawPayload as Record<string, unknown>;
    const downloadId = payload.downloadId;
    const clientId = payload.clientId;
    const rawOutcome = payload.outcome;
    if (
      typeof downloadId !== "string"
      || typeof clientId !== "string"
      || typeof rawOutcome !== "object"
      || rawOutcome === null
    ) {
      return;
    }

    const job = this.activeJobs.get(downloadId);
    if (!job || job.clientId !== clientId || job.sidecarFinished) {
      return;
    }
    job.sidecarFinished = true;

    const outcome = rawOutcome as Record<string, unknown>;
    const status = outcome.status;
    const resumeKey = mediaDownloadResumeKey(job.mediaKey);

    if (status === "cancelled") {
      this.releaseJob(job);
      await this.removeResumableEntry(resumeKey).catch(() => {});
      this.emitFinished({
        downloadId: job.downloadId,
        filename: job.filename,
        mediaKey: job.mediaKey,
        state: "cancelled",
      });
      return;
    }

    if (status === "failed") {
      this.releaseJob(job);
      if (job.cancelled) {
        await this.removeResumableEntry(resumeKey).catch(() => {});
        this.emitFinished({
          downloadId: job.downloadId,
          filename: job.filename,
          mediaKey: job.mediaKey,
          state: "cancelled",
        });
        return;
      }
      const code =
        typeof outcome.code === "string" && SIDECAR_ERROR_CODES.has(outcome.code as MediaDownloadErrorCode)
          ? (outcome.code as MediaDownloadErrorCode)
          : "internal";
      const message =
        typeof outcome.message === "string" && outcome.message.length > 0
          ? outcome.message
          : staticErrorMessageForCode(code);
      const retryAfterMs =
        typeof outcome.retryAfterMs === "number" && Number.isFinite(outcome.retryAfterMs) && outcome.retryAfterMs >= 0
          ? outcome.retryAfterMs
          : null;
      const resumable = outcome.resumable === true;
      if (!resumable) {
        await this.removeResumableEntry(resumeKey).catch(() => {});
      }
      const eventPayload: MediaDownloadFinishedEvent = {
        code,
        downloadId: job.downloadId,
        filename: job.filename,
        mediaKey: job.mediaKey,
        message,
        retryAfterMs,
        state: "failed",
      };
      if (resumable) {
        eventPayload.resumable = true;
        if (
          typeof outcome.bytesReceived === "number"
          && Number.isFinite(outcome.bytesReceived)
          && outcome.bytesReceived >= 0
        ) {
          eventPayload.bytesReceived = outcome.bytesReceived;
        }
        if (
          typeof outcome.totalBytes === "number"
          && Number.isFinite(outcome.totalBytes)
          && outcome.totalBytes >= 0
        ) {
          eventPayload.totalBytes = outcome.totalBytes;
        } else if (outcome.totalBytes === null) {
          eventPayload.totalBytes = null;
        }
      }
      this.emitFinished(eventPayload);
      return;
    }

    if (status !== "completed") {
      this.releaseJob(job);
      await this.removeResumableEntry(resumeKey).catch(() => {});
      this.emitFinished({
        code: "internal",
        downloadId: job.downloadId,
        filename: job.filename,
        mediaKey: job.mediaKey,
        message: staticErrorMessageForCode("internal"),
        state: "failed",
      });
      return;
    }

    await this.removeResumableEntry(resumeKey).catch(() => {});

    const stagedFilename = outcome.stagedFilename;
    const size = outcome.size;
    const sha256 = outcome.sha256;
    if (
      typeof stagedFilename !== "string"
      || !STAGED_FILENAME_RE.test(stagedFilename)
      || typeof size !== "number"
      || !Number.isSafeInteger(size)
      || size < 0
      || !isValidMediaDownloadSha256(sha256)
    ) {
      this.releaseJob(job);
      this.emitFinished({
        code: "publish_failed",
        downloadId: job.downloadId,
        filename: job.filename,
        mediaKey: job.mediaKey,
        message: staticErrorMessageForCode("publish_failed"),
        state: "failed",
      });
      return;
    }

    await this.publishCompletedDownload(job, {
      sha256: sha256.toLowerCase(),
      size,
      stagedFilename,
    });
  }

  private isJobAuthorized(job: ActiveDownloadJob): boolean {
    if (job.cancelled || job.sidecarStopped) return false;
    if (job.generation !== downloadGeneration(job.clientId)) return false;
    if (this.assertMayWrite) {
      try {
        this.assertMayWrite(job.clientId);
      } catch {
        return false;
      }
    }
    return true;
  }

  private async publishCompletedDownload(
    job: ActiveDownloadJob,
    completed: { stagedFilename: string; size: number; sha256: string },
  ): Promise<void> {
    let stagedHandle: fs.promises.FileHandle | null = null;
    let verifiedStagedPath: string | null = null;

    try {
      const canonicalStagingDir = await this.fsOps.realpath(this.getStagingDir());
      const candidateStagedPath = path.join(canonicalStagingDir, completed.stagedFilename);

      const stagedLstat = await this.fsOps.lstat(candidateStagedPath);
      if (stagedLstat.isSymbolicLink() || !stagedLstat.isFile()) {
        throw new PublishError("publish_failed", staticErrorMessageForCode("publish_failed"));
      }
      const realStagedPath = await this.fsOps.realpath(candidateStagedPath);
      if (
        path.dirname(realStagedPath) !== canonicalStagingDir
        || path.basename(realStagedPath) !== completed.stagedFilename
      ) {
        throw new PublishError("publish_failed", staticErrorMessageForCode("publish_failed"));
      }
      verifiedStagedPath = realStagedPath;

      if (!this.isJobAuthorized(job)) {
        throw new PublishCancelledError();
      }

      const opened = await this.fsOps.openReadOnly(verifiedStagedPath, this.platform);
      stagedHandle = opened.handle;
      const stagedStats = opened.stats;
      if (!stagedStats.isFile() || stagedStats.size !== BigInt(completed.size)) {
        throw new PublishError("publish_failed", staticErrorMessageForCode("publish_failed"));
      }
      if (this.platform !== "win32" && typeof process.getuid === "function") {
        if (Number(stagedStats.uid) !== process.getuid()) {
          throw new PublishError("publish_failed", staticErrorMessageForCode("publish_failed"));
        }
      }

      let published: PublishedDownloadTarget;
      if (job.saveAs && job.savePath) {
        published = await this.publishSaveAs(
          job,
          stagedHandle,
          verifiedStagedPath,
          stagedStats,
          job.savePath,
          completed.size,
          completed.sha256,
        );
      } else {
        published = await this.publishAutoSave(
          job,
          stagedHandle,
          verifiedStagedPath,
          stagedStats,
          this.getDownloadsDir(),
          job.filename,
          completed.size,
          completed.sha256,
        );
      }

      if (!this.isJobAuthorized(job)) {
        throw new PublishCancelledError();
      }

      const record = await recordCompletedMediaDownload({
        clientId: job.clientId,
        filePath: published.publishedPath,
        filename: path.basename(published.publishedPath) || job.filename,
        generation: job.generation,
        mediaKey: job.mediaKey,
        sha256: completed.sha256,
        size: completed.size,
      });

      if (!record || !this.isJobAuthorized(job)) {
        throw new PublishCancelledError();
      }

      // Close and unlink the staged file before signalling completion so the
      // staging directory is empty and published hardlinks have nlink === 1
      // when listeners observe the finished event (and final ctimeNs is settled
      // before warming the verified fingerprint cache).
      if (stagedHandle) {
        await stagedHandle.close().catch(() => {});
        stagedHandle = null;
      }
      if (verifiedStagedPath) {
        const pathToUnlink = verifiedStagedPath;
        verifiedStagedPath = null;
        await this.fsOps.unlink(pathToUnlink).catch(() => {});
      }

      if (published.expectedStats && published.expectedStats.ino !== 0n && this.isJobAuthorized(job)) {
        try {
          const publishedStats = await this.fsOps.lstat(published.publishedPath);
          if (
            !publishedStats.isSymbolicLink()
            && publishedStats.isFile()
            && publishedStats.ino !== 0n
            && publishedStats.dev === published.expectedStats.dev
            && publishedStats.ino === published.expectedStats.ino
            && publishedStats.size === BigInt(completed.size)
            && publishedStats.mtimeNs === published.expectedStats.mtimeNs
            && this.isJobAuthorized(job)
          ) {
            warmVerifiedMediaDownloadFingerprint(job.mediaKey, record, publishedStats);
          }
        } catch {
          // Best-effort fingerprint warm; cold-start verification remains the fallback.
        }
      }

      this.releaseJob(job);
      this.emitFinished({
        downloadId: job.downloadId,
        filename: record.filename,
        localUrl: mediaDownloadPreviewUrl(record),
        mediaKey: job.mediaKey,
        size: record.size,
        state: "completed",
      });
    } catch (error) {
      if (job.sidecarStopped) {
        return;
      }
      this.releaseJob(job);
      if (error instanceof PublishCancelledError || job.cancelled || job.abortController.signal.aborted) {
        this.emitFinished({
          downloadId: job.downloadId,
          filename: job.filename,
          mediaKey: job.mediaKey,
          state: "cancelled",
        });
        return;
      }
      let code: MediaDownloadErrorCode = "publish_failed";
      if (error instanceof PublishError) {
        code = error.code;
      } else if (isDiskFullErrno(error)) {
        code = "disk_full";
      }
      console.warn(`[downloads] Publish failed (code=${code})`);
      this.emitFinished({
        code,
        downloadId: job.downloadId,
        filename: job.filename,
        mediaKey: job.mediaKey,
        message: staticErrorMessageForCode(code),
        state: "failed",
      });
    } finally {
      // Always close stagedHandle BEFORE unlinking stagedPath (prevents Windows EBUSY/nlink==2).
      if (stagedHandle) {
        await stagedHandle.close().catch(() => {});
        stagedHandle = null;
      }
      if (verifiedStagedPath) {
        await this.fsOps.unlink(verifiedStagedPath).catch(() => {});
      }
    }
  }

  private async publishAutoSave(
    job: ActiveDownloadJob,
    stagedHandle: fs.promises.FileHandle,
    stagedPath: string,
    stagedStats: fs.BigIntStats,
    destDir: string,
    filename: string,
    size: number,
    expectedSha256: string,
  ): Promise<PublishedDownloadTarget> {
    await this.fsOps.mkdir(destDir);

    if (this.platform !== "win32") {
      const fastPath = await this.tryHardlinkWithCollisions(stagedPath, destDir, filename);
      if (fastPath !== null) {
        return { expectedStats: stagedStats, publishedPath: fastPath };
      }
    }

    return this.copyPublishNonOverwriting(
      job,
      stagedHandle,
      destDir,
      filename,
      size,
      expectedSha256,
    );
  }

  private async publishSaveAs(
    job: ActiveDownloadJob,
    stagedHandle: fs.promises.FileHandle,
    stagedPath: string,
    stagedStats: fs.BigIntStats,
    chosenPath: string,
    size: number,
    expectedSha256: string,
  ): Promise<PublishedDownloadTarget> {
    let targetExists = false;
    try {
      const existing = await this.fsOps.lstat(chosenPath);
      if (existing.isSymbolicLink() || existing.isDirectory() || !existing.isFile()) {
        throw new PublishError("publish_failed", staticErrorMessageForCode("publish_failed"));
      }
      targetExists = true;
    } catch (error) {
      if (error instanceof PublishError) throw error;
      if (getErrnoCode(error) !== "ENOENT") {
        throw new PublishError("publish_failed", staticErrorMessageForCode("publish_failed"));
      }
    }

    const destDir = path.dirname(chosenPath);
    const desiredName = path.basename(chosenPath);

    if (!targetExists) {
      return this.publishAutoSave(
        job,
        stagedHandle,
        stagedPath,
        stagedStats,
        destDir,
        desiredName,
        size,
        expectedSha256,
      );
    }

    this.emitSavingProgress(job, 0, size);
    await this.ensureDestinationDiskReserve(destDir, size);

    const tempPart = path.join(destDir, `.tungstn-${randomUUID()}.part`);
    let partHandle: fs.promises.FileHandle | null = null;
    try {
      partHandle = await this.fsOps.openExclusiveWrite(tempPart);
      const copiedSha256 = await this.copyHandleContents(job, stagedHandle, partHandle, size);
      await partHandle.sync();
      const partStats = copiedSha256 === expectedSha256
        ? await partHandle.stat({ bigint: true })
        : null;
      await partHandle.close();
      partHandle = null;

      if (!this.isJobAuthorized(job)) {
        throw new PublishCancelledError();
      }
      try {
        const rechecked = await this.fsOps.lstat(chosenPath);
        if (rechecked.isSymbolicLink() || rechecked.isDirectory() || !rechecked.isFile()) {
          throw new PublishError("publish_failed", staticErrorMessageForCode("publish_failed"));
        }
      } catch (error) {
        if (error instanceof PublishError) throw error;
        if (getErrnoCode(error) !== "ENOENT") {
          throw new PublishError("publish_failed", staticErrorMessageForCode("publish_failed"));
        }
      }

      await this.fsOps.rename(tempPart, chosenPath);
      return { expectedStats: partStats, publishedPath: chosenPath };
    } finally {
      if (partHandle) {
        await partHandle.close().catch(() => {});
      }
      await this.fsOps.unlink(tempPart).catch(() => {});
    }
  }

  private async tryHardlinkWithCollisions(
    sourcePath: string,
    destDir: string,
    filename: string,
  ): Promise<string | null> {
    for (let attempt = 0; attempt <= MAX_COLLISION_RETRIES; attempt += 1) {
      const candidate = buildCollisionCandidate(destDir, filename, attempt);
      try {
        await this.fsOps.link(sourcePath, candidate);
        return candidate;
      } catch (error) {
        const code = getErrnoCode(error);
        if (code === "EEXIST") continue;
        if (code && HARDLINK_FALLBACK_ERRCODES.has(code)) {
          return null;
        }
        throw error;
      }
    }
    throw new PublishError("publish_failed", staticErrorMessageForCode("publish_failed"));
  }

  private async probeHardlinkSupport(destDir: string): Promise<boolean> {
    const probeSrc = path.join(destDir, `.tungstn-probe-${randomUUID()}.tmp`);
    const probeDst = path.join(destDir, `.tungstn-probe-${randomUUID()}.tmp`);
    let probeHandle: fs.promises.FileHandle | null = null;
    try {
      probeHandle = await this.fsOps.openExclusiveWrite(probeSrc);
      await probeHandle.close();
      probeHandle = null;
      try {
        await this.fsOps.link(probeSrc, probeDst);
        return true;
      } catch (error) {
        const code = getErrnoCode(error);
        if (code && HARDLINK_FALLBACK_ERRCODES.has(code)) {
          return false;
        }
        throw error;
      }
    } finally {
      if (probeHandle) {
        await probeHandle.close().catch(() => {});
      }
      await this.fsOps.unlink(probeDst).catch(() => {});
      await this.fsOps.unlink(probeSrc).catch(() => {});
    }
  }

  private async ensureDestinationDiskReserve(
    destDir: string,
    size: number,
  ): Promise<void> {
    let stats: { bavail: number | bigint; bsize: number | bigint };
    try {
      stats = await this.fsOps.statfs(destDir);
    } catch (error) {
      const code = getErrnoCode(error);
      if (code === "ENOSYS" || code === "ENOTSUP" || code === "EOPNOTSUPP") {
        return;
      }
      throw error;
    }
    const available = BigInt(stats.bavail) * BigInt(stats.bsize);
    const required = BigInt(size) + FREE_DISK_RESERVE_BYTES;
    if (available < required) {
      throw new PublishError("disk_full", staticErrorMessageForCode("disk_full"));
    }
  }

  private async copyPublishNonOverwriting(
    job: ActiveDownloadJob,
    stagedHandle: fs.promises.FileHandle,
    destDir: string,
    filename: string,
    size: number,
    expectedSha256: string,
  ): Promise<PublishedDownloadTarget> {
    this.emitSavingProgress(job, 0, size);
    await this.ensureDestinationDiskReserve(destDir, size);

    const supportsHardlinks = await this.probeHardlinkSupport(destDir);

    if (supportsHardlinks) {
      const tempPart = path.join(destDir, `.tungstn-${randomUUID()}.part`);
      let partHandle: fs.promises.FileHandle | null = null;
      try {
        partHandle = await this.fsOps.openExclusiveWrite(tempPart);
        const copiedSha256 = await this.copyHandleContents(job, stagedHandle, partHandle, size);
        await partHandle.sync();
        const partStats = copiedSha256 === expectedSha256
          ? await partHandle.stat({ bigint: true })
          : null;
        await partHandle.close();
        partHandle = null;

        if (!this.isJobAuthorized(job)) {
          throw new PublishCancelledError();
        }
        const linkedPath = await this.tryHardlinkWithCollisions(tempPart, destDir, filename);
        if (linkedPath === null) {
          throw new PublishError("publish_failed", staticErrorMessageForCode("publish_failed"));
        }
        return { expectedStats: partStats, publishedPath: linkedPath };
      } finally {
        if (partHandle) {
          await partHandle.close().catch(() => {});
        }
        await this.fsOps.unlink(tempPart).catch(() => {});
      }
    }

    // Non-hardlink filesystem (FAT32/exFAT/SMB): stream once straight into exclusive final path.
    let targetPath: string | null = null;
    let targetHandle: fs.promises.FileHandle | null = null;
    for (let attempt = 0; attempt <= MAX_COLLISION_RETRIES; attempt += 1) {
      const candidate = buildCollisionCandidate(destDir, filename, attempt);
      try {
        targetHandle = await this.fsOps.openExclusiveWrite(candidate);
        targetPath = candidate;
        break;
      } catch (error) {
        if (getErrnoCode(error) === "EEXIST") continue;
        throw error;
      }
    }
    if (!targetHandle || !targetPath) {
      throw new PublishError("publish_failed", staticErrorMessageForCode("publish_failed"));
    }

    let committed = false;
    try {
      const copiedSha256 = await this.copyHandleContents(job, stagedHandle, targetHandle, size);
      await targetHandle.sync();
      const targetStats = copiedSha256 === expectedSha256
        ? await targetHandle.stat({ bigint: true })
        : null;
      await targetHandle.close();
      targetHandle = null;

      if (!this.isJobAuthorized(job)) {
        throw new PublishCancelledError();
      }
      committed = true;
      return { expectedStats: targetStats, publishedPath: targetPath };
    } finally {
      if (targetHandle) {
        await targetHandle.close().catch(() => {});
      }
      if (!committed) {
        await this.fsOps.unlink(targetPath).catch(() => {});
      }
    }
  }

  private async copyHandleContents(
    job: ActiveDownloadJob,
    sourceHandle: fs.promises.FileHandle,
    destHandle: fs.promises.FileHandle,
    totalSize: number,
  ): Promise<string> {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    let position = 0;
    let lastEmitAt = Date.now();

    for (;;) {
      if (job.abortController.signal.aborted || !this.isJobAuthorized(job)) {
        throw new PublishCancelledError();
      }
      const { bytesRead } = await sourceHandle.read(buffer, 0, buffer.length, position);
      if (bytesRead <= 0) break;
      hash.update(buffer.subarray(0, bytesRead));

      let written = 0;
      while (written < bytesRead) {
        if (job.abortController.signal.aborted || !this.isJobAuthorized(job)) {
          throw new PublishCancelledError();
        }
        const res = await destHandle.write(buffer, written, bytesRead - written, position + written);
        written += res.bytesWritten;
      }

      position += bytesRead;
      const now = Date.now();
      if (position >= totalSize || now - lastEmitAt >= SAVING_PROGRESS_THROTTLE_MS) {
        lastEmitAt = now;
        this.emitSavingProgress(job, position, totalSize);
      }
    }

    if (position !== totalSize) {
      throw new PublishError("publish_failed", staticErrorMessageForCode("publish_failed"));
    }
    return hash.digest("hex");
  }

  private emitSavingProgress(
    job: ActiveDownloadJob,
    bytesCopied: number,
    totalSize: number,
  ): void {
    if (job.cancelled || job.sidecarStopped) return;
    job.phase = "saving";
    job.bytesReceived = bytesCopied;
    job.totalBytes = totalSize;
    this.emitProgress({
      bytesReceived: bytesCopied,
      downloadId: job.downloadId,
      mediaKey: job.mediaKey,
      phase: "saving",
      totalBytes: totalSize,
    });
  }

  private releaseJob(job: ActiveDownloadJob): void {
    this.activeJobs.delete(job.downloadId);
    if (this.activeByMediaKey.get(job.mediaKey) === job.downloadId) {
      this.activeByMediaKey.delete(job.mediaKey);
    }
  }

  private emitProgress(event: MediaDownloadProgressEvent): void {
    this.sendToTrustedRenderer("media-download-progress", event);
  }

  private emitFinished(event: MediaDownloadFinishedEvent): void {
    this.sendToTrustedRenderer("media-download-finished", event);
  }

  private sendToTrustedRenderer(
    channel: "media-download-progress" | "media-download-finished",
    payload: unknown,
  ): void {
    const win = this.getMainWindow();
    if (
      !win
      || win.isDestroyed()
      || win.webContents.isDestroyed()
      || win.webContents.isCrashed()
      || !isTrustedAppFrame(win.webContents.mainFrame, win, this.policy)
    ) {
      return;
    }
    win.webContents.send(channel, payload);
  }
}
