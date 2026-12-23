import { getElectronApi, missingPlatformApiResult } from "./electron-api";
export { downloadFilenameExtension, revealDownloadOnly, sanitizeDownloadFilename } from "../../../electron/download-filename";

export interface MediaDownloadFinishedEvent {
  filename: string;
  mediaKey: string;
  state: "completed" | "cancelled" | "interrupted";
}

export interface MediaDownloadStatus {
  downloaded: boolean;
  downloadedAt: number | null;
  filename: string | null;
  localUrl: string | null;
  size: number | null;
}

export interface MediaDownloadOpenResult {
  ok: boolean;
  reason?: string;
}

export interface MediaDownloadReadResult {
  data?: string;
  mimeType?: string;
  ok: boolean;
  reason?: string;
}

const noopUnlisten = () => {};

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

export async function registerMediaDownloadIntent(options: {
    ticket: string;
    blobUrl?: string;
  filename: string;
  mediaKey: string;
}): Promise<void> {
  await getElectronApi()?.registerMediaDownloadIntent?.(options);
}

export async function getMediaDownloadStatus(
  mediaKey: string,
): Promise<MediaDownloadStatus> {
  return getElectronApi()?.getMediaDownloadStatus?.(mediaKey)
    ?? emptyMediaDownloadStatus();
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

export function onMediaDownloadFinished(
  callback: (event: MediaDownloadFinishedEvent) => void,
): () => void {
  return getElectronApi()?.onMediaDownloadFinished?.(callback) ?? noopUnlisten;
}
