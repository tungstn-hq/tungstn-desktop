import { downloadKeyClientId, scopedDownloadKey } from "../../../../../electron/download-key";
import * as mediaBridge from "@/core/bridge/media";
import { isMxcUrl } from "@/shared/media-thumbnail-cache-url";
import { readMediaDownload } from "@/core/platform/media-downloads";
import { normalizedMimeType } from "../../model/media-classification";

export class MediaDownloadReadError extends Error {
  readonly reason: string;

  constructor(reason: string, message?: string) {
    super(message ?? reason);
    this.name = "MediaDownloadReadError";
    this.reason = reason;
  }
}

function base64ToArrayBuffer(data: string): ArrayBuffer {
  const binary = window.atob(data);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return buffer;
}

export async function fetchMediaBytes({
  clientId,
  sourceJson,
  url,
}: {
  clientId?: string | null;
  sourceJson?: string | null;
  url: string;
}): Promise<{ bytes: ArrayBuffer; mimeType: string }> {
  if (!clientId) throw new Error("Media requires an account");
  if (!sourceJson && !isMxcUrl(url)) {
    throw new Error("Media source is unavailable");
  }
  const response = sourceJson
    ? await mediaBridge.fetchMediaSource(clientId, sourceJson)
    : await mediaBridge.fetchMedia(clientId, url);
  return {
    bytes: base64ToArrayBuffer(response.data),
    mimeType: response.mimeType || "application/octet-stream",
  };
}

async function readMediaDownloadBytes(
  mediaKey: string,
): Promise<{ bytes: ArrayBuffer; mimeType: string }> {
  const response = await readMediaDownload(mediaKey);
  if (!response.ok || typeof response.data !== "string") {
    throw new MediaDownloadReadError(
      response.reason || "missing",
      response.reason || "Media download preview failed",
    );
  }
  return {
    bytes: base64ToArrayBuffer(response.data),
    mimeType: response.mimeType || "application/octet-stream",
  };
}

export async function fetchPlayableMediaBytes({
  clientId,
  localMediaKey,
  localUrl,
  sourceJson,
  url,
}: {
  clientId?: string | null;
  localMediaKey: string | null;
  localUrl: string | null;
  sourceJson?: string | null;
  url: string;
}): Promise<{ bytes: ArrayBuffer; mimeType: string }> {
  if (clientId && localMediaKey && localUrl && downloadKeyClientId(localMediaKey) === clientId) {
    try {
      return await readMediaDownloadBytes(localMediaKey);
    } catch (error) {
      if (error instanceof MediaDownloadReadError && error.reason === "too_large") {
        throw error;
      }
      // Keep playback available if a stale preload or missing local file makes
      // the saved-download fast path unavailable.
    }
  }
  return fetchMediaBytes({ clientId, sourceJson, url });
}

export interface DownloadedMediaStatus {
  downloaded: boolean;
  downloadedAt: number | null;
  filename: string | null;
  localUrl: string | null;
  size: number | null;
}

export function emptyDownloadedMediaStatus(): DownloadedMediaStatus {
  return {
    downloaded: false,
    downloadedAt: null,
    filename: null,
    localUrl: null,
    size: null,
  };
}

export async function createMediaDownloadKey(clientId: string, input: string): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Secure hashing is unavailable for media downloads");
  }

  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(input),
  );
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return scopedDownloadKey(clientId, `sha256:${hex}`);
}

export function mediaDownloadIdentity({
  filename,
  size,
  sourceJson,
  url,
}: {
  filename: string;
  size: number | null;
  sourceJson?: string | null;
  url: string;
}): string {
  return JSON.stringify({
    filename,
    size,
    source: sourceJson ? { encrypted: sourceJson } : { url },
  });
}

export function mediaBlobType(
  preferredMimeType?: string | null,
  fetchedMimeType?: string | null,
): string {
  return normalizedMimeType(preferredMimeType)
    ?? normalizedMimeType(fetchedMimeType)
    ?? "application/octet-stream";
}
