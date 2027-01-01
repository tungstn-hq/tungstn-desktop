import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
} from "react";
import {
  cancelMediaDownload,
  getMediaDownloadStatus,
  listActiveMediaDownloads,
  onMediaDownloadFinished,
  onMediaDownloadProgress,
  openMediaDownload,
  sanitizeDownloadFilename,
  showMediaDownload,
  startMediaDownload,
  type MediaDownloadErrorCode,
  type MediaDownloadFinishedEvent,
  type MediaDownloadProgressEvent,
} from "@/core/platform/media-downloads";
import { isMxcUrl } from "@/shared/media-thumbnail-cache-url";
import {
  createMediaDownloadKey,
  emptyDownloadedMediaStatus,
  mediaDownloadIdentity,
  type DownloadedMediaStatus,
} from "./media-download-service";

export type MediaDownloadState =
  | "idle"
  | "starting"
  | "queued"
  | "connecting"
  | "downloading"
  | "verifying"
  | "saving"
  | "cancelling"
  | "completed"
  | "cancelled"
  | "failed";

interface MediaDownloadStoreEntry {
  downloadId: string | null;
  state: MediaDownloadState;
  bytesReceived: number;
  totalBytes: number | null;
  bytesPerSecond: number | null;
  etaSeconds: number | null;
  errorCode: MediaDownloadErrorCode | null;
  errorMessage: string | null;
  retryAfterMs: number | null;
  retryReadyAt: number | null;
  lastProgressAt: number | null;
  lastProgressBytes: number;
  completedStatus: DownloadedMediaStatus | null;
}

const IDLE_ENTRY: MediaDownloadStoreEntry = Object.freeze({
  bytesPerSecond: null,
  bytesReceived: 0,
  completedStatus: null,
  downloadId: null,
  errorCode: null,
  errorMessage: null,
  etaSeconds: null,
  lastProgressAt: null,
  lastProgressBytes: 0,
  retryAfterMs: null,
  retryReadyAt: null,
  state: "idle",
  totalBytes: null,
});

const ACTIVE_STATES = new Set<MediaDownloadState>([
  "starting",
  "queued",
  "connecting",
  "downloading",
  "verifying",
  "saving",
  "cancelling",
]);

const SPEED_EMA_ALPHA = 0.3;

const storeEntries = new Map<string, MediaDownloadStoreEntry>();
const storeListeners = new Set<() => void>();
const hydratedClients = new Set<string>();
let unsubscribeProgress: (() => void) | null = null;
let unsubscribeFinished: (() => void) | null = null;

function notifyStoreListeners(): void {
  for (const listener of storeListeners) {
    listener();
  }
}

function setStoreEntry(mediaKey: string, entry: MediaDownloadStoreEntry): void {
  storeEntries.set(mediaKey, entry);
  notifyStoreListeners();
}

function getStoreEntry(mediaKey: string | null): MediaDownloadStoreEntry {
  if (!mediaKey) return IDLE_ENTRY;
  return storeEntries.get(mediaKey) ?? IDLE_ENTRY;
}

function isActiveDownloadState(state: MediaDownloadState): boolean {
  return ACTIVE_STATES.has(state);
}

function handleProgressEvent(event: MediaDownloadProgressEvent): void {
  const existing = storeEntries.get(event.mediaKey);
  if (
    existing
    && existing.downloadId === event.downloadId
    && (existing.state === "completed" || existing.state === "cancelled" || existing.state === "failed")
  ) {
    return;
  }

  const now = Date.now();
  let bytesPerSecond: number | null = existing?.bytesPerSecond ?? null;
  let etaSeconds: number | null = existing?.etaSeconds ?? null;
  let lastProgressAt = existing?.lastProgressAt ?? null;
  let lastProgressBytes = existing?.lastProgressBytes ?? 0;

  if (event.phase === "downloading" || event.phase === "saving") {
    const phaseChanged = existing?.state !== event.phase && existing?.state !== "cancelling";
    if (phaseChanged) {
      bytesPerSecond = null;
      etaSeconds = null;
      lastProgressAt = now;
      lastProgressBytes = event.bytesReceived;
    } else if (lastProgressAt !== null) {
      const dtSeconds = (now - lastProgressAt) / 1000;
      const deltaBytes = event.bytesReceived - lastProgressBytes;
      if (dtSeconds >= 0.1 && deltaBytes >= 0) {
        const instantSpeed = deltaBytes / dtSeconds;
        bytesPerSecond = bytesPerSecond !== null
          ? bytesPerSecond * (1 - SPEED_EMA_ALPHA) + instantSpeed * SPEED_EMA_ALPHA
          : instantSpeed;
        lastProgressAt = now;
        lastProgressBytes = event.bytesReceived;
      }
    } else {
      lastProgressAt = now;
      lastProgressBytes = event.bytesReceived;
    }

    if (event.totalBytes !== null && event.totalBytes > 0 && bytesPerSecond !== null && bytesPerSecond > 1) {
      const remaining = Math.max(0, event.totalBytes - event.bytesReceived);
      etaSeconds = Math.ceil(remaining / bytesPerSecond);
    } else {
      etaSeconds = null;
    }
  } else {
    bytesPerSecond = null;
    etaSeconds = null;
    lastProgressAt = null;
    lastProgressBytes = event.bytesReceived;
  }

  const nextState: MediaDownloadState =
    existing?.state === "cancelling" && existing.downloadId === event.downloadId
      ? "cancelling"
      : event.phase;

  setStoreEntry(event.mediaKey, {
    bytesPerSecond,
    bytesReceived: event.bytesReceived,
    completedStatus: existing?.completedStatus ?? null,
    downloadId: event.downloadId,
    errorCode: null,
    errorMessage: null,
    etaSeconds,
    lastProgressAt,
    lastProgressBytes,
    retryAfterMs: null,
    retryReadyAt: null,
    state: nextState,
    totalBytes: event.totalBytes,
  });
}

function handleFinishedEvent(event: MediaDownloadFinishedEvent): void {
  const existing = storeEntries.get(event.mediaKey);
  if (
    event.downloadId
    && existing?.downloadId
    && existing.downloadId !== event.downloadId
    && isActiveDownloadState(existing.state)
  ) {
    return;
  }

  if (event.state === "completed") {
    const completedStatus: DownloadedMediaStatus | null = event.localUrl
      ? {
          downloaded: true,
          downloadedAt: Date.now(),
          filename: event.filename,
          localUrl: event.localUrl,
          size: event.size ?? existing?.totalBytes ?? null,
        }
      : existing?.completedStatus ?? null;
    setStoreEntry(event.mediaKey, {
      bytesPerSecond: null,
      bytesReceived: event.size ?? existing?.bytesReceived ?? 0,
      completedStatus,
      downloadId: event.downloadId ?? existing?.downloadId ?? null,
      errorCode: null,
      errorMessage: null,
      etaSeconds: null,
      lastProgressAt: null,
      lastProgressBytes: 0,
      retryAfterMs: null,
      retryReadyAt: null,
      state: "completed",
      totalBytes: event.size ?? existing?.totalBytes ?? null,
    });
    return;
  }

  if (event.state === "cancelled") {
    setStoreEntry(event.mediaKey, {
      ...IDLE_ENTRY,
      completedStatus: existing?.completedStatus ?? null,
      downloadId: event.downloadId ?? null,
      state: "cancelled",
    });
    return;
  }

  const retryAfterMs =
    typeof event.retryAfterMs === "number" && Number.isFinite(event.retryAfterMs) && event.retryAfterMs > 0
      ? event.retryAfterMs
      : null;
  const retryReadyAt =
    event.code === "rate_limited" && retryAfterMs !== null
      ? Date.now() + retryAfterMs
      : null;

  setStoreEntry(event.mediaKey, {
    ...IDLE_ENTRY,
    completedStatus: existing?.completedStatus ?? null,
    downloadId: event.downloadId ?? null,
    errorCode: event.code ?? "internal",
    errorMessage: event.message ?? null,
    retryAfterMs,
    retryReadyAt,
    state: "failed",
  });
}

function attachGlobalListenersIfNeeded(): void {
  if (unsubscribeProgress || unsubscribeFinished) return;
  unsubscribeProgress = onMediaDownloadProgress(handleProgressEvent);
  unsubscribeFinished = onMediaDownloadFinished(handleFinishedEvent);
}

function detachGlobalListenersIfUnused(): void {
  if (storeListeners.size > 0) return;
  unsubscribeProgress?.();
  unsubscribeProgress = null;
  unsubscribeFinished?.();
  unsubscribeFinished = null;
  hydratedClients.clear();
}

function subscribeMediaDownloadStore(listener: () => void): () => void {
  storeListeners.add(listener);
  attachGlobalListenersIfNeeded();
  return () => {
    storeListeners.delete(listener);
    detachGlobalListenersIfUnused();
  };
}

function hydrateActiveDownloadsForClient(clientId: string): void {
  if (hydratedClients.has(clientId)) return;
  hydratedClients.add(clientId);
  void listActiveMediaDownloads({ clientId })
    .then((items) => {
      if (!hydratedClients.has(clientId)) return;
      let changed = false;
      for (const item of items) {
        const existing = storeEntries.get(item.mediaKey);
        if (
          existing
          && existing.downloadId === item.downloadId
          && !isActiveDownloadState(existing.state)
        ) {
          continue;
        }
        storeEntries.set(item.mediaKey, {
          bytesPerSecond: existing?.bytesPerSecond ?? null,
          bytesReceived: item.bytesReceived,
          completedStatus: existing?.completedStatus ?? null,
          downloadId: item.downloadId,
          errorCode: null,
          errorMessage: null,
          etaSeconds: existing?.etaSeconds ?? null,
          lastProgressAt: existing?.lastProgressAt ?? Date.now(),
          lastProgressBytes: item.bytesReceived,
          retryAfterMs: null,
          retryReadyAt: null,
          state: item.cancelling ? "cancelling" : item.phase,
          totalBytes: item.totalBytes,
        });
        changed = true;
      }
      if (changed) notifyStoreListeners();
    })
    .catch(() => {
      hydratedClients.delete(clientId);
    });
}

export function resetMediaDownloadStore(): void {
  storeEntries.clear();
  hydratedClients.clear();
  unsubscribeProgress?.();
  unsubscribeProgress = null;
  unsubscribeFinished?.();
  unsubscribeFinished = null;
  notifyStoreListeners();
}

export interface MediaDownloadController {
  bytesPerSecond: number | null;
  bytesReceived: number;
  downloadFailed: boolean;
  downloadId: string | null;
  downloadProgress: number;
  downloadState: MediaDownloadState;
  downloadStatus: DownloadedMediaStatus;
  errorCode: MediaDownloadErrorCode | null;
  errorMessage: string | null;
  etaSeconds: number | null;
  handleCancel: () => void;
  handleDownload: (options?: { forceRedownload?: boolean; saveAs?: boolean }) => void;
  handleOpenDownloaded: () => void;
  handlePrimaryAction: () => void;
  handleRetry: () => void;
  handleSaveAs: () => void;
  handleShowDownloaded: (event?: MouseEvent<HTMLButtonElement>) => void;
  isBusy: boolean;
  isCancelling: boolean;
  isDownloading: boolean;
  isIndeterminate: boolean;
  isOpening: boolean;
  mediaKey: string | null;
  progressPercent: number;
  retryAfterMs: number | null;
  retryCountdownSeconds: number | null;
  showProgress: boolean;
  statusReady: boolean;
  totalBytes: number | null;
  unavailable: boolean;
}

export function useMediaDownload({
  clientId,
  filename,
  size,
  sourceJson,
  url,
}: {
  clientId?: string | null;
  filename: string;
  size: number | null;
  sourceJson?: string | null;
  url: string;
}): MediaDownloadController {
  const [isOpening, setIsOpening] = useState(false);
  const [openFailed, setOpenFailed] = useState(false);
  const [keyGenerationFailed, setKeyGenerationFailed] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const identity = mediaDownloadIdentity({ filename, size, sourceJson, url });
  const [resolved, setResolved] = useState<{ clientId: string; identity: string; key: string } | null>(null);
  const mediaKey = resolved?.clientId === clientId && resolved?.identity === identity ? resolved.key : null;
  const [storedStatus, setStoredStatus] = useState<{ key: string; status: DownloadedMediaStatus } | null>(null);
  const requestedKey = useRef<string | null>(null);
  const unavailable = !clientId || (!sourceJson && !isMxcUrl(url)) || keyGenerationFailed;

  const entry = useSyncExternalStore(
    subscribeMediaDownloadStore,
    () => getStoreEntry(mediaKey),
    () => IDLE_ENTRY,
  );

  const refreshDownloadStatus = useCallback(async (key: string) => {
    let status: DownloadedMediaStatus;
    try {
      status = await getMediaDownloadStatus(key);
    } catch {
      status = emptyDownloadedMediaStatus();
    }
    if (requestedKey.current === key) {
      setStoredStatus({ key, status: { ...status, localUrl: status.localUrl ?? null } });
    }
  }, []);

  useEffect(() => {
    if (!clientId || (!sourceJson && !isMxcUrl(url))) return;
    hydrateActiveDownloadsForClient(clientId);
  }, [clientId, sourceJson, url]);

  useEffect(() => {
    let cancelled = false;
    requestedKey.current = null;
    setResolved(null);
    setStoredStatus(null);
    setOpenFailed(false);
    setKeyGenerationFailed(false);
    if (clientId && (sourceJson || isMxcUrl(url))) {
      void createMediaDownloadKey(clientId, identity)
        .then((key) => {
          if (cancelled) return;
          requestedKey.current = key;
          setResolved({ clientId, identity, key });
          void refreshDownloadStatus(key);
        })
        .catch(() => {
          if (cancelled) return;
          setKeyGenerationFailed(true);
        });
    }
    return () => {
      cancelled = true;
      requestedKey.current = null;
    };
  }, [clientId, identity, refreshDownloadStatus, sourceJson, url]);

  useEffect(() => {
    if (!mediaKey || entry.state !== "completed") return;
    if (entry.completedStatus) {
      if (requestedKey.current === mediaKey) {
        setStoredStatus({ key: mediaKey, status: entry.completedStatus });
      }
      return;
    }
    void refreshDownloadStatus(mediaKey);
  }, [entry.completedStatus, entry.state, mediaKey, refreshDownloadStatus]);

  useEffect(() => {
    const retryReadyAt = entry.retryReadyAt;
    if (retryReadyAt === null) return undefined;
    setNowMs(Date.now());
    if (Date.now() >= retryReadyAt) return undefined;
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNowMs(current);
      if (current >= retryReadyAt) {
        window.clearInterval(timer);
      }
    }, 500);
    return () => window.clearInterval(timer);
  }, [entry.retryReadyAt]);

  const effectiveStoredStatus =
    mediaKey && storedStatus?.key === mediaKey
      ? storedStatus.status
      : (entry.completedStatus ?? emptyDownloadedMediaStatus());
  const statusReady = unavailable || Boolean(mediaKey && storedStatus?.key === mediaKey);

  const retryCountdownSeconds =
    entry.retryReadyAt !== null && entry.retryReadyAt > nowMs
      ? Math.max(1, Math.ceil((entry.retryReadyAt - nowMs) / 1000))
      : null;

  const isDownloading = isActiveDownloadState(entry.state);
  const isCancelling = entry.state === "cancelling";

  const handleOpenDownloaded = useCallback(() => {
    if (!mediaKey || isOpening) return;
    setIsOpening(true);
    setOpenFailed(false);
    void openMediaDownload(mediaKey)
      .then((result) => {
        if (!result.ok && result.reason !== "cancelled") {
          if (result.reason === "missing" && requestedKey.current === mediaKey) {
            setStoredStatus({ key: mediaKey, status: emptyDownloadedMediaStatus() });
            const existing = storeEntries.get(mediaKey);
            if (existing?.completedStatus) {
              setStoreEntry(mediaKey, { ...existing, completedStatus: null, state: "idle" });
            }
          }
          setOpenFailed(true);
        }
      })
      .finally(() => setIsOpening(false));
  }, [isOpening, mediaKey]);

  const handleShowDownloaded = useCallback((event?: MouseEvent<HTMLButtonElement>) => {
    event?.stopPropagation();
    if (!mediaKey) return;
    setOpenFailed(false);
    void showMediaDownload(mediaKey).then((result) => {
      if (!result.ok) {
        if (result.reason === "missing" && requestedKey.current === mediaKey) {
          setStoredStatus({ key: mediaKey, status: emptyDownloadedMediaStatus() });
          const existing = storeEntries.get(mediaKey);
          if (existing?.completedStatus) {
            setStoreEntry(mediaKey, { ...existing, completedStatus: null, state: "idle" });
          }
        }
        setOpenFailed(true);
      }
    });
  }, [mediaKey]);

  const handleDownload = useCallback((options?: { forceRedownload?: boolean; saveAs?: boolean }) => {
    if (unavailable || !mediaKey || !clientId) return;
    const currentEntry = getStoreEntry(mediaKey);
    if (isActiveDownloadState(currentEntry.state)) return;
    if (currentEntry.retryReadyAt !== null && Date.now() < currentEntry.retryReadyAt) return;

    setOpenFailed(false);
    const safeName = sanitizeDownloadFilename(filename);
    setStoreEntry(mediaKey, {
      ...IDLE_ENTRY,
      completedStatus: currentEntry.completedStatus,
      state: "starting",
    });

    void startMediaDownload({
      clientId,
      filename: safeName,
      forceRedownload: options?.forceRedownload,
      mediaKey,
      saveAs: options?.saveAs,
      sourceJson: sourceJson ?? undefined,
      url: sourceJson ? undefined : url,
    })
      .then((result) => {
        const latest = getStoreEntry(mediaKey);
        if (result.alreadyDownloaded && result.status) {
          if (requestedKey.current === mediaKey) {
            setStoredStatus({
              key: mediaKey,
              status: { ...result.status, localUrl: result.status.localUrl ?? null },
            });
          }
          setStoreEntry(mediaKey, {
            ...IDLE_ENTRY,
            completedStatus: { ...result.status, localUrl: result.status.localUrl ?? null },
            state: "completed",
          });
          return;
        }
        if (result.state === "cancelled") {
          if (latest.state === "starting") {
            setStoreEntry(mediaKey, {
              ...IDLE_ENTRY,
              completedStatus: latest.completedStatus,
              state: options?.saveAs ? "idle" : "cancelled",
            });
          }
          return;
        }
        if (result.state === "failed") {
          if (latest.state === "starting") {
            setStoreEntry(mediaKey, {
              ...IDLE_ENTRY,
              completedStatus: latest.completedStatus,
              downloadId: result.downloadId ?? null,
              errorCode: result.code ?? "internal",
              errorMessage: result.message ?? null,
              state: "failed",
            });
          }
          return;
        }
        if (
          result.downloadId
          && latest.state === "starting"
        ) {
          const nextState: MediaDownloadState = result.progress?.phase ?? result.state;
          setStoreEntry(mediaKey, {
            ...latest,
            bytesReceived: result.progress?.bytesReceived ?? latest.bytesReceived,
            downloadId: result.downloadId,
            state: nextState,
            totalBytes: result.progress?.totalBytes ?? latest.totalBytes,
          });
        }
      })
      .catch(() => {
        const latest = getStoreEntry(mediaKey);
        if (latest.state === "starting") {
          setStoreEntry(mediaKey, {
            ...IDLE_ENTRY,
            completedStatus: latest.completedStatus,
            errorCode: "internal",
            errorMessage: null,
            state: "failed",
          });
        }
      });
  }, [clientId, filename, mediaKey, sourceJson, unavailable, url]);

  const handleSaveAs = useCallback(() => {
    handleDownload({ saveAs: true });
  }, [handleDownload]);

  const handleRetry = useCallback(() => {
    handleDownload({ forceRedownload: false });
  }, [handleDownload]);

  const handleCancel = useCallback(() => {
    if (!clientId || !mediaKey) return;
    const currentEntry = getStoreEntry(mediaKey);
    if (!currentEntry.downloadId || !isActiveDownloadState(currentEntry.state) || currentEntry.state === "cancelling") {
      return;
    }
    const targetDownloadId = currentEntry.downloadId;
    setStoreEntry(mediaKey, {
      ...currentEntry,
      state: "cancelling",
    });
    void cancelMediaDownload({ clientId, downloadId: targetDownloadId })
      .then((res) => {
        if (!res.ok) {
          const latest = getStoreEntry(mediaKey);
          if (latest.downloadId === targetDownloadId && latest.state === "cancelling") {
            setStoreEntry(mediaKey, {
              ...IDLE_ENTRY,
              completedStatus: latest.completedStatus,
              state: "cancelled",
            });
          }
        }
      })
      .catch(() => {
        const latest = getStoreEntry(mediaKey);
        if (latest.downloadId === targetDownloadId && latest.state === "cancelling") {
          setStoreEntry(mediaKey, {
            ...IDLE_ENTRY,
            completedStatus: latest.completedStatus,
            state: "cancelled",
          });
        }
      });
  }, [clientId, mediaKey]);

  const handlePrimaryAction = useCallback(() => {
    if (effectiveStoredStatus.downloaded) {
      handleOpenDownloaded();
      return;
    }
    handleDownload();
  }, [effectiveStoredStatus.downloaded, handleDownload, handleOpenDownloaded]);

  const hasDeterminateTotal =
    entry.totalBytes !== null
    && entry.totalBytes > 0
    && (entry.state === "downloading" || entry.state === "saving" || entry.state === "cancelling");
  const isIndeterminate = isDownloading && !hasDeterminateTotal && entry.state !== "verifying";

  let downloadProgress = 0;
  if (hasDeterminateTotal && entry.totalBytes !== null) {
    downloadProgress = Math.min(1, Math.max(0, entry.bytesReceived / entry.totalBytes));
  } else if (entry.state === "verifying") {
    downloadProgress = 1;
  }

  const showProgress = isDownloading;
  const progressPercent = Math.round(downloadProgress * 100);
  const isBusy = isDownloading || isOpening || (!unavailable && !mediaKey);
  const downloadFailed = entry.state === "failed" || openFailed;

  return {
    bytesPerSecond: entry.bytesPerSecond,
    bytesReceived: entry.bytesReceived,
    downloadFailed,
    downloadId: entry.downloadId,
    downloadProgress,
    downloadState: entry.state,
    downloadStatus: effectiveStoredStatus,
    errorCode: entry.state === "failed" ? entry.errorCode : null,
    errorMessage: entry.state === "failed" ? entry.errorMessage : null,
    etaSeconds: entry.etaSeconds,
    handleCancel,
    handleDownload,
    handleOpenDownloaded,
    handlePrimaryAction,
    handleRetry,
    handleSaveAs,
    handleShowDownloaded,
    isBusy,
    isCancelling,
    isDownloading,
    isIndeterminate,
    isOpening,
    mediaKey,
    progressPercent,
    retryAfterMs: entry.retryAfterMs,
    retryCountdownSeconds,
    showProgress,
    statusReady,
    totalBytes: entry.totalBytes,
    unavailable,
  };
}
