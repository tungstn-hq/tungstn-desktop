import type {
  ActiveMediaDownloadInfo,
  ClipboardImageResult,
  MediaDownloadCancelResult,
  MediaDownloadCopyFileResult,
  MediaDownloadDiscardResult,
  MediaDownloadErrorCode,
  MediaDownloadFinishedEvent,
  MediaDownloadOpenResult,
  MediaDownloadPhase,
  MediaDownloadProgressEvent,
  MediaDownloadReadResult,
  MediaDownloadStartOptions,
  MediaDownloadStartResult,
  MediaDownloadStatus,
  ResumableMediaDownloadInfo,
} from "../../../electron/preload-api";
import { normalizeElectronClipboardImageError } from "./clipboard-image-error";
import { getElectronApi, missingPlatformApiResult } from "./electron-api";
export {
  downloadFilenameExtension,
  revealDownloadOnly,
  sanitizeDownloadFilename,
} from "../../../electron/download-filename";

export type {
  ActiveMediaDownloadInfo,
  ClipboardImageResult,
  MediaDownloadCancelResult,
  MediaDownloadCopyFileResult,
  MediaDownloadDiscardResult,
  MediaDownloadErrorCode,
  MediaDownloadFinishedEvent,
  MediaDownloadOpenResult,
  MediaDownloadPhase,
  MediaDownloadProgressEvent,
  MediaDownloadReadResult,
  MediaDownloadStartOptions,
  MediaDownloadStartResult,
  MediaDownloadStatus,
  ResumableMediaDownloadInfo,
};

const noopUnlisten = () => {};
const IPC_MISSING_MEDIA_DOWNLOAD_RE = /(?:^|:\s*)\[missing\](?:\s|$)/;
const IPC_UNSUPPORTED_PLATFORM_RE = /(?:^|:\s*)\[unsupported_platform\](?:\s|$)/;

export class MediaDownloadMissingError extends Error {
  readonly reason = "missing" as const;

  constructor(message = "Media download not found") {
    super(message);
    this.name = "MediaDownloadMissingError";
  }
}

export function isMediaDownloadMissingError(
  value: unknown,
): value is MediaDownloadMissingError {
  return value instanceof MediaDownloadMissingError;
}

export class MediaDownloadCopyFileUnsupportedError extends Error {
  readonly reason = "unsupported_platform" as const;

  constructor(message = "Copying files to the clipboard is not supported on this platform.") {
    super(message);
    this.name = "MediaDownloadCopyFileUnsupportedError";
  }
}

export function isMediaDownloadCopyFileUnsupportedError(
  value: unknown,
): value is MediaDownloadCopyFileUnsupportedError {
  return value instanceof MediaDownloadCopyFileUnsupportedError;
}

export function emptyMediaDownloadStatus(): MediaDownloadStatus {
  return {
    downloaded: false,
    downloadedAt: null,
    filename: null,
    localUrl: null,
    size: null,
  };
}

export async function registerEncryptedThumbnailSource(options: {
  clientId: string;
  sourceJson: string;
}): Promise<{ token: string }> {
  const api = getElectronApi();
  if (!api?.registerEncryptedThumbnailSource) {
    throw new Error("Encrypted thumbnail registration is unavailable outside Electron");
  }
  return api.registerEncryptedThumbnailSource(options);
}

export async function startMediaDownload(
  options: MediaDownloadStartOptions,
): Promise<MediaDownloadStartResult> {
  const api = getElectronApi();
  if (!api?.startMediaDownload) {
    return {
      code: "internal",
      message: "Media download is unavailable outside Electron.",
      state: "failed",
    };
  }
  return api.startMediaDownload(options);
}

export async function cancelMediaDownload(options: {
  clientId: string;
  downloadId: string;
}): Promise<MediaDownloadCancelResult> {
  return getElectronApi()?.cancelMediaDownload?.(options) ?? { ok: false };
}

export async function listActiveMediaDownloads(options: {
  clientId: string;
}): Promise<ActiveMediaDownloadInfo[]> {
  return getElectronApi()?.listActiveMediaDownloads?.(options) ?? [];
}

export async function listResumableMediaDownloads(options: {
  clientId: string;
}): Promise<ResumableMediaDownloadInfo[]> {
  return getElectronApi()?.listResumableMediaDownloads?.(options) ?? [];
}

export async function discardResumableMediaDownload(options: {
  clientId: string;
  mediaKey: string;
}): Promise<MediaDownloadDiscardResult> {
  return getElectronApi()?.discardResumableMediaDownload?.(options) ?? { ok: false };
}

export async function getMediaDownloadStatus(
  mediaKey: string,
  legacyMediaKey?: string | null,
): Promise<MediaDownloadStatus> {
  const api = getElectronApi();
  if (!api?.getMediaDownloadStatus) {
    return emptyMediaDownloadStatus();
  }
  if (typeof legacyMediaKey === "string" && legacyMediaKey.length > 0 && legacyMediaKey !== mediaKey) {
    return api.getMediaDownloadStatus(mediaKey, legacyMediaKey);
  }
  return api.getMediaDownloadStatus(mediaKey);
}

export async function openMediaDownload(
  mediaKey: string,
): Promise<MediaDownloadOpenResult> {
  return getElectronApi()?.openMediaDownload?.(mediaKey)
    ?? missingPlatformApiResult("Media download open");
}

export async function showMediaDownload(
  mediaKey: string,
): Promise<MediaDownloadOpenResult> {
  return getElectronApi()?.showMediaDownload?.(mediaKey)
    ?? missingPlatformApiResult("Media download reveal");
}

export async function readMediaDownload(
  mediaKey: string,
): Promise<MediaDownloadReadResult> {
  return getElectronApi()?.readMediaDownload?.(mediaKey)
    ?? missingPlatformApiResult("Media download read");
}

export function canCopyMediaDownloadImage(): boolean {
  return typeof getElectronApi()?.copyMediaDownloadImage === "function";
}

export async function copyMediaDownloadImage(options: {
  clientId: string;
  mediaKey: string;
}): Promise<ClipboardImageResult> {
  const api = getElectronApi();
  if (typeof api?.copyMediaDownloadImage !== "function") {
    throw new Error("Media download image copy is unavailable outside Electron.");
  }
  try {
    const result = await api.copyMediaDownloadImage(options);
    return { animatedFrameOnly: result?.animatedFrameOnly === true };
  } catch (error) {
    if (error instanceof Error && IPC_MISSING_MEDIA_DOWNLOAD_RE.test(error.message)) {
      throw new MediaDownloadMissingError();
    }
    throw normalizeElectronClipboardImageError(error);
  }
}

export function canCopyMediaDownloadFile(): boolean {
  return typeof getElectronApi()?.copyMediaDownloadFile === "function";
}

export async function copyMediaDownloadFile(options: {
  clientId: string;
  mediaKey: string;
}): Promise<MediaDownloadCopyFileResult> {
  const api = getElectronApi();
  if (typeof api?.copyMediaDownloadFile !== "function") {
    throw new Error("Media download file copy is unavailable outside Electron.");
  }
  try {
    await api.copyMediaDownloadFile(options);
    return { ok: true };
  } catch (error) {
    if (error instanceof Error && IPC_MISSING_MEDIA_DOWNLOAD_RE.test(error.message)) {
      throw new MediaDownloadMissingError();
    }
    if (error instanceof Error && IPC_UNSUPPORTED_PLATFORM_RE.test(error.message)) {
      throw new MediaDownloadCopyFileUnsupportedError();
    }
    throw new Error("Could not copy file to clipboard.");
  }
}

export function canStartMediaDownloadDrag(): boolean {
  return typeof getElectronApi()?.startMediaDownloadDrag === "function";
}

export function startMediaDownloadDrag(options: {
  clientId: string;
  mediaKey: string;
}): boolean {
  const api = getElectronApi();
  if (typeof api?.startMediaDownloadDrag !== "function") {
    return false;
  }
  api.startMediaDownloadDrag(options);
  return true;
}

export function onMediaDownloadProgress(
  callback: (event: MediaDownloadProgressEvent) => void,
): () => void {
  return getElectronApi()?.onMediaDownloadProgress?.(callback) ?? noopUnlisten;
}

export function onMediaDownloadFinished(
  callback: (event: MediaDownloadFinishedEvent) => void,
): () => void {
  return getElectronApi()?.onMediaDownloadFinished?.(callback) ?? noopUnlisten;
}
