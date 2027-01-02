import { useEffect, useState } from "react";
import { readMediaDownload } from "@/core/platform/media-downloads";
import { registerActiveWorkspaceResetter } from "@/stores/active-workspace-reset-registry";
import { downloadKeyClientId } from "../../../../../electron/download-key";
import { fetchPlayableMediaBytes, uint8ArrayToExactArrayBuffer } from "./media-download-service";
import { decodeTextFilePreview, TEXT_FILE_DOWNLOAD_LIMIT, type TextFilePreview } from "./text-file-preview";
import type { MediaDownloadController } from "./use-media-download";

interface TextFilePreviewCacheEntry {
  clientId: string;
  localUrl: string | null;
  preview: TextFilePreview | null;
  charCount: number;
}

interface PendingPreviewEntry {
  clientId: string;
  promise: Promise<TextFilePreview | null>;
}

export const PREVIEW_CACHE_LIMIT = 256;
export const PREVIEW_CACHE_MAX_CHARS = 4 * 1024 * 1024;

const previews = new Map<string, TextFilePreviewCacheEntry>();
const pendingPreviews = new Map<string, PendingPreviewEntry>();
const clientEpochs = new Map<string, number>();
let globalEpoch = 0;
let totalCachedChars = 0;

function currentClientEpoch(clientId: string): number {
  return clientEpochs.get(clientId) ?? 0;
}

function bumpClientEpoch(clientId: string): void {
  clientEpochs.set(clientId, currentClientEpoch(clientId) + 1);
}

function deleteCachedPreview(key: string): boolean {
  const existing = previews.get(key);
  if (!existing) return false;
  previews.delete(key);
  totalCachedChars = Math.max(0, totalCachedChars - existing.charCount);
  return true;
}

function touchCachedPreview(key: string, entry: TextFilePreviewCacheEntry): void {
  previews.delete(key);
  previews.set(key, entry);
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
  if (existing) {
    deleteCachedPreview(key);
  }
  previews.set(key, entry);
  totalCachedChars += entry.charCount;
  while (
    previews.size > 1
    && (previews.size > PREVIEW_CACHE_LIMIT || totalCachedChars > PREVIEW_CACHE_MAX_CHARS)
  ) {
    const oldest = previews.keys().next().value;
    if (oldest === undefined || oldest === key) break;
    deleteCachedPreview(oldest);
  }
}

export function clearTextFilePreviewsForClient(clientId: string): void {
  bumpClientEpoch(clientId);
  for (const [key, entry] of previews.entries()) {
    if (entry.clientId === clientId) {
      deleteCachedPreview(key);
    }
  }
  for (const [requestKey, entry] of pendingPreviews.entries()) {
    if (entry.clientId === clientId) {
      pendingPreviews.delete(requestKey);
    }
  }
}

export function resetTextFilePreviews(): void {
  globalEpoch += 1;
  clientEpochs.clear();
  previews.clear();
  pendingPreviews.clear();
  totalCachedChars = 0;
}

export function getTextFilePreviewCacheStatsForTests(): {
  entries: number;
  totalChars: number;
} {
  return {
    entries: previews.size,
    totalChars: totalCachedChars,
  };
}

registerActiveWorkspaceResetter("text-file-previews", resetTextFilePreviews);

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
    if (!key || !clientId) return;
    const activeClientId = clientId;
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
      touchCachedPreview(key, cached);
      setState({ key, preview: cached.preview });
      return;
    }
    if (shouldRetryNegativeLocally) {
      deleteCachedPreview(key);
    }

    const requestKey = `${key}:${effectiveLocalUrl ?? ""}`;
    let pending = pendingPreviews.get(requestKey);
    if (!pending) {
      const capturedGlobalEpoch = globalEpoch;
      const capturedClientEpoch = currentClientEpoch(activeClientId);
      let loadBytes: Promise<ArrayBuffer | null>;
      if (allowNetworkFetch) {
        loadBytes = fetchPlayableMediaBytes({
          clientId: activeClientId,
          localMediaKey,
          localUrl,
          sourceJson,
          url,
        }).then(({ bytes }) => bytes);
      } else if (localMediaKey) {
        loadBytes = readLocalTextFileBytes(localMediaKey);
      } else {
        loadBytes = Promise.resolve(null);
      }

      const pendingEntry: PendingPreviewEntry = {
        clientId: activeClientId,
        promise: Promise.resolve(null),
      };
      pendingEntry.promise = loadBytes
        .then((bytes) => (bytes ? decodeTextFilePreview(bytes) : null))
        .catch(() => null)
        .then((preview) => {
          if (pendingPreviews.get(requestKey) === pendingEntry) {
            pendingPreviews.delete(requestKey);
          }
          if (
            capturedGlobalEpoch !== globalEpoch
            || capturedClientEpoch !== currentClientEpoch(activeClientId)
          ) {
            return null;
          }
          setCachedPreview(key, {
            clientId: activeClientId,
            localUrl: effectiveLocalUrl,
            preview,
            charCount: preview?.text.length ?? 0,
          });
          return preview;
        });
      pending = pendingEntry;
      pendingPreviews.set(requestKey, pendingEntry);
    }
    void pending.promise.then((preview) => {
      if (!cancelled) setState({ key, preview });
    });
    return () => { cancelled = true; };
  }, [allowNetworkFetch, clientId, hasLocalDownload, key, localMediaKey, localUrl, sourceJson, url]);

  return key && state?.key === key ? state.preview : null;
}
