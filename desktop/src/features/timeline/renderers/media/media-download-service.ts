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

export function maxBase64LengthForBytes(maxBytes: number): number {
  return 4 * Math.ceil(maxBytes / 3);
}

function estimatedDecodedBase64Bytes(compact: string): number {
  if (compact.length === 0) return 0;
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  return Math.floor((compact.length * 3) / 4) - padding;
}

export function base64ToArrayBuffer(
  data: string,
  options?: { maxBytes?: number; onTooLarge?: () => Error },
): ArrayBuffer {
  const compact = /\s/.test(data) ? data.replace(/\s+/g, "") : data;
  const maxBytes = options?.maxBytes;
  if (maxBytes !== undefined) {
    if (
      compact.length > maxBase64LengthForBytes(maxBytes)
      || estimatedDecodedBase64Bytes(compact) > maxBytes
    ) {
      throw options?.onTooLarge?.() ?? new Error("Decoded data exceeds byte limit");
    }
  }
  const binary = window.atob(compact);
  if (maxBytes !== undefined && binary.length > maxBytes) {
    throw options?.onTooLarge?.() ?? new Error("Decoded data exceeds byte limit");
  }
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return buffer;
}

export function uint8ArrayToExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.byteOffset === 0
    && bytes.byteLength === bytes.buffer.byteLength
    && bytes.buffer instanceof ArrayBuffer
  ) {
    return bytes.buffer;
  }
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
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
  if (!response.ok || !(response.bytes instanceof Uint8Array)) {
    throw new MediaDownloadReadError(
      response.reason || "missing",
      response.reason || "Media download preview failed",
    );
  }
  return {
    bytes: uint8ArrayToExactArrayBuffer(response.bytes),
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
  sourceJson,
  url,
}: {
  filename?: string;
  size?: number | null;
  sourceJson?: string | null;
  url: string;
}): string {
  return JSON.stringify({
    source: sourceJson ? { encrypted: sourceJson } : { url },
  });
}

export function legacyMediaDownloadIdentity({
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
