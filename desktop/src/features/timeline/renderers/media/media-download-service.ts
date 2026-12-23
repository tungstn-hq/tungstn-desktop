import { scopedDownloadKey, downloadKeyClientId } from "../../../../../electron/download-key";
import * as mediaBridge from "@/core/bridge/media";
import { isMxcUrl } from "@/shared/media-thumbnail-cache-url";
import {
  onMediaDownloadFinished,
  readMediaDownload,
  registerMediaDownloadIntent,
  sanitizeDownloadFilename,
} from "@/core/platform/media-downloads";
import { normalizedMimeType } from "../../model/media-classification";

const DOWNLOAD_FILENAME_MAX_LENGTH = 180;
const DOWNLOAD_FILENAME_EXTENSION_MAX_LENGTH = 32;

function base64ToArrayBuffer(data: string): ArrayBuffer {
  const binary = window.atob(data);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return buffer;
}

export async function downloadMediaFile({
  clientId,
  filename,
  mediaKey,
  sourceJson,
  url,
}: {
  clientId?: string | null;
  filename: string;
  mediaKey: string;
  sourceJson?: string | null;
  url: string;
}): Promise<void> {
  const safeName = truncateDownloadFilename(trimDownloadFilenameEdges(sanitizeDownloadFilename(filename))) || "attachment";
  const intent = { filename: safeName, mediaKey, ticket: createDownloadIframeToken() };
  await registerMediaDownloadIntent(intent);
  const response = await fetchMediaBytes({ clientId, sourceJson, url });
  const blob = new Blob([response.bytes], {
    type: response.mimeType,
  });
  await downloadBlobInSandbox(blob, intent);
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
    throw new Error(response.reason || "Media download preview failed");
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
    } catch {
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

function fallbackHash(value: string): string {
  let hash = 2_166_136_261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return `fnv1a:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export async function createMediaDownloadKey(clientId: string, input: string): Promise<string> {
  if (!globalThis.crypto?.subtle) return scopedDownloadKey(clientId, fallbackHash(input));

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

export function waitForMediaDownloadFinished(
  mediaKey: string,
  timeoutMs = 120_000,
): {
  cancel: () => void;
  promise: Promise<{ filename: string; mediaKey: string; state: "completed" | "cancelled" | "interrupted" }>;
} {
  let unsubscribe: (() => void) | null = null;
  let timeout: ReturnType<typeof setTimeout> | null = null;
  let settled = false;

  const cleanup = () => {
    if (timeout) window.clearTimeout(timeout);
    timeout = null;
    unsubscribe?.();
    unsubscribe = null;
  };

  const promise = new Promise<{ filename: string; mediaKey: string; state: "completed" | "cancelled" | "interrupted" }>(
    (resolve, reject) => {
      unsubscribe = onMediaDownloadFinished((event) => {
        if (event.mediaKey !== mediaKey || settled) return;
        settled = true;
        cleanup();
        resolve(event);
      });
      timeout = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("Download did not finish"));
      }, timeoutMs);
    },
  );

  return {
    cancel: () => {
      if (settled) return;
      settled = true;
      cleanup();
    },
    promise,
  };
}

let downloadIframe: HTMLIFrameElement | null = null;
let downloadIframeLoaded: Promise<void> | null = null;
let downloadIframeToken: string | null = null;

function getUsercontentUrl(): string {
  return new URL("usercontent/index.html", window.location.href).toString();
}

function createDownloadIframeToken(): string {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();

  if (globalThis.crypto?.getRandomValues) {
    const bytes = new Uint8Array(32);
    globalThis.crypto.getRandomValues(bytes);
    return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  throw new Error("Download sandbox token generator is unavailable");
}

function trimDownloadFilenameEdges(value: string): string {
  return value.replace(/^[\s.]+|[\s.]+$/g, "");
}

function truncateDownloadFilename(value: string): string {
  if (value.length <= DOWNLOAD_FILENAME_MAX_LENGTH) return value;

  const extensionStart = value.lastIndexOf(".");
  if (extensionStart > 0) {
    const extension = value.slice(extensionStart);
    if (
      extension.length <= DOWNLOAD_FILENAME_EXTENSION_MAX_LENGTH
      && extension.length < DOWNLOAD_FILENAME_MAX_LENGTH
    ) {
      return `${value.slice(0, DOWNLOAD_FILENAME_MAX_LENGTH - extension.length)}${extension}`;
    }
  }

  return value.slice(0, DOWNLOAD_FILENAME_MAX_LENGTH);
}

function getDownloadIframe(): HTMLIFrameElement {
  if (downloadIframe?.isConnected) return downloadIframe;

  const token = createDownloadIframeToken();
  const iframe = document.createElement("iframe");
  iframe.hidden = true;
  iframe.tabIndex = -1;
  iframe.setAttribute("aria-hidden", "true");
  iframe.setAttribute("sandbox", "allow-scripts allow-downloads");
  iframe.setAttribute("data-file-download-iframe", "true");
  downloadIframeLoaded = new Promise((resolve) => {
    iframe.addEventListener("load", () => resolve(), { once: true });
  });
  iframe.src = `${getUsercontentUrl()}#${encodeURIComponent(token)}`;
  document.body.appendChild(iframe);
  downloadIframe = iframe;
  downloadIframeToken = token;
  return iframe;
}

async function downloadBlobInSandbox(blob: Blob, intent: { filename: string; mediaKey: string; ticket: string }): Promise<void> {
  const iframe = getDownloadIframe();
  await downloadIframeLoaded;
  if (!iframe.contentWindow || !downloadIframeToken) {
    throw new Error("Download sandbox is unavailable");
  }
  // The opaque sandbox owns the blob URL. Bind that exact Chromium download
  // to its account before clicking, including for simultaneous downloads.
  const { port1, port2 } = new MessageChannel();
  const frame = iframe.contentWindow;
  await new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      port1.close();
      reject(new Error("Download sandbox timed out"));
    }, 30_000);
    port1.onmessage = async ({ data }) => {
      try {
        if (typeof data !== "string") throw new Error("Invalid sandbox download URL");
        await registerMediaDownloadIntent({ ...intent, blobUrl: data });
        port1.postMessage("download");
        resolve();
      } catch (error) { reject(error); }
      finally { window.clearTimeout(timeout); port1.close(); }
    };
    frame.postMessage({
      token: downloadIframeToken,
      auto: true,
      blob,
      download: intent.filename,
      textContent: intent.filename,
    }, "*", [port2]);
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
