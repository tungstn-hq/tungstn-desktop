import { useEffect, useState } from "react";
import { readMediaDownload } from "@/core/platform/media-downloads";
import { downloadKeyClientId } from "../../../../../electron/download-key";
import { fetchPlayableMediaBytes } from "./media-download-service";
import { decodeTextFilePreview, TEXT_FILE_DOWNLOAD_LIMIT, type TextFilePreview } from "./text-file-preview";
import type { MediaDownloadController } from "./use-media-download";

interface TextFilePreviewCacheEntry {
  localUrl: string | null;
  preview: TextFilePreview | null;
}

const previews = new Map<string, TextFilePreviewCacheEntry>();
const pendingPreviews = new Map<string, Promise<TextFilePreview | null>>();
const PREVIEW_CACHE_LIMIT = 256;

function uint8ArrayToExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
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

async function readLocalTextFileBytes(localMediaKey: string): Promise<ArrayBuffer | null> {
  const response = await readMediaDownload(localMediaKey);
  if (!response.ok || !(response.bytes instanceof Uint8Array)) {
    return null;
  }
  return uint8ArrayToExactArrayBuffer(response.bytes);
}

function setCachedPreview(key: string, entry: TextFilePreviewCacheEntry): void {
  const existing = previews.get(key);
  if (existing?.preview && !entry.preview) {
    return;
  }
  previews.delete(key);
  previews.set(key, entry);
  while (previews.size > PREVIEW_CACHE_LIMIT) {
    const oldest = previews.keys().next().value;
    if (oldest === undefined) break;
    previews.delete(oldest);
  }
}

export function useTextFilePreview({
  clientId,
  enabled,
  download,
  size,
  sourceJson,
  url,
}: {
  clientId?: string | null;
  enabled: boolean;
  download: MediaDownloadController;
  size: number | null;
  sourceJson?: string | null;
  url: string;
}): TextFilePreview | null {
  const localUrl = download.downloadStatus.localUrl;
  const localMediaKey = download.mediaKey;
  const localSize = download.downloadStatus.size;
  const allowNetworkFetch =
    size !== null
    && Number.isFinite(size)
    && size >= 0
    && size <= TEXT_FILE_DOWNLOAD_LIMIT;
  const localSizeKnownTooLarge =
    Boolean(localUrl)
    && localSize !== null
    && (!Number.isFinite(localSize) || localSize < 0 || localSize > TEXT_FILE_DOWNLOAD_LIMIT);
  const hasLocalDownload = Boolean(
    clientId
    && localUrl
    && localMediaKey
    && !localSizeKnownTooLarge
    && downloadKeyClientId(localMediaKey) === clientId,
  );
  const canPreview =
    enabled
    && download.statusReady
    && !download.unavailable
    && !localSizeKnownTooLarge
    && (allowNetworkFetch || hasLocalDownload);
  const key = canPreview && clientId ? JSON.stringify([clientId, sourceJson || url]) : null;
  const [state, setState] = useState<{ key: string; preview: TextFilePreview | null } | null>(null);

  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    const effectiveLocalUrl = hasLocalDownload ? localUrl : null;
    const cached = previews.get(key);
    const shouldRetryNegativeLocally = Boolean(
      cached
      && cached.preview === null
      && effectiveLocalUrl !== null
      && cached.localUrl !== effectiveLocalUrl,
    );
    if (cached && !shouldRetryNegativeLocally) {
      previews.delete(key);
      previews.set(key, cached);
      setState({ key, preview: cached.preview });
      return;
    }
    if (shouldRetryNegativeLocally) {
      previews.delete(key);
    }

    const requestKey = `${key}:${effectiveLocalUrl ?? ""}`;
    let pending = pendingPreviews.get(requestKey);
    if (!pending) {
      let loadBytes: Promise<ArrayBuffer | null>;
      if (allowNetworkFetch) {
        loadBytes = fetchPlayableMediaBytes({ clientId, localMediaKey, localUrl, sourceJson, url })
          .then(({ bytes }) => bytes);
      } else if (localMediaKey) {
        loadBytes = readLocalTextFileBytes(localMediaKey);
      } else {
        loadBytes = Promise.resolve(null);
      }

      pending = loadBytes
        .then((bytes) => (bytes ? decodeTextFilePreview(bytes) : null))
        .catch(() => null)
        .then((preview) => {
          pendingPreviews.delete(requestKey);
          setCachedPreview(key, { localUrl: effectiveLocalUrl, preview });
          return preview;
        });
      pendingPreviews.set(requestKey, pending);
    }
    void pending.then((preview) => {
      if (!cancelled) setState({ key, preview });
    });
    return () => { cancelled = true; };
  }, [allowNetworkFetch, clientId, hasLocalDownload, key, localMediaKey, localUrl, sourceJson, url]);

  return key && state?.key === key ? state.preview : null;
}
