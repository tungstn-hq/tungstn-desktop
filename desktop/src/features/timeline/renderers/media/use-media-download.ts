import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
} from "react";
import { downloadKeyClientId } from "../../../../../electron/download-key";
import {
  cancelMediaDownload,
  discardResumableMediaDownload,
  getMediaDownloadStatus,
  listActiveMediaDownloads,
  listResumableMediaDownloads,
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
import { registerActiveWorkspaceResetter } from "@/stores/active-workspace-reset-registry";
import {
  createMediaDownloadKey,
  emptyDownloadedMediaStatus,
  legacyMediaDownloadIdentity,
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
  resumable: boolean;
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
  resumable: false,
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
const MAX_STORE_ENTRIES = 512;

const storeEntries = new Map<string, MediaDownloadStoreEntry>();
const storeListeners = new Set<() => void>();
const hydratedClients = new Set<string>();
const pendingSidecarRestartResumableRefreshes = new Map<string, Map<string, string | null>>();
let unsubscribeProgress: (() => void) | null = null;
let unsubscribeFinished: (() => void) | null = null;

function notifyStoreListeners(): void {
  for (const listener of storeListeners) {
    listener();
  }
}

function pruneStoreEntries(): void {
  if (storeEntries.size <= MAX_STORE_ENTRIES) return;
  for (const [key, entry] of storeEntries.entries()) {
    if (storeEntries.size <= MAX_STORE_ENTRIES) break;
    if (isActiveDownloadState(entry.state)) continue;
    storeEntries.delete(key);
  }
}

function writeStoreEntry(mediaKey: string, entry: MediaDownloadStoreEntry): void {
  storeEntries.delete(mediaKey);
  storeEntries.set(mediaKey, entry);
  pruneStoreEntries();
}

function setStoreEntry(mediaKey: string, entry: MediaDownloadStoreEntry): void {
  writeStoreEntry(mediaKey, entry);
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
  if (
    existing
    && isActiveDownloadState(existing.state)
    && existing.downloadId !== null
    && existing.downloadId !== event.downloadId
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
    } else if (event.bytesReceived < lastProgressBytes) {
      // Handle 200 OK restart after a rejected/unsupported Range resume.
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
    resumable: false,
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
      resumable: false,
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
      resumable: false,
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
  const resumable =
    typeof event.resumable === "boolean"
      ? event.resumable
      : Boolean(existing?.state === "starting" && existing.resumable);
  const bytesReceived = resumable
    ? (event.bytesReceived ?? existing?.bytesReceived ?? 0)
    : 0;
  const totalBytes = resumable
    ? (event.totalBytes ?? existing?.totalBytes ?? null)
    : null;

  setStoreEntry(event.mediaKey, {
    ...IDLE_ENTRY,
    bytesReceived,
    completedStatus: existing?.completedStatus ?? null,
    downloadId: event.downloadId ?? null,
    errorCode: event.code ?? "internal",
    errorMessage: event.message ?? null,
    resumable,
    retryAfterMs,
    retryReadyAt,
    state: "failed",
    totalBytes,
  });

  if (event.code === "sidecar_restarted" && typeof event.resumable !== "boolean") {
    const clientId = downloadKeyClientId(event.mediaKey);
    if (clientId) {
      refreshResumableAfterSidecarRestart(clientId, event.mediaKey, event.downloadId ?? null);
    }
  }
}

function refreshResumableAfterSidecarRestart(
  clientId: string,
  mediaKey: string,
  downloadId: string | null,
): void {
  const existingTargets = pendingSidecarRestartResumableRefreshes.get(clientId);
  if (existingTargets) {
    existingTargets.set(mediaKey, downloadId);
    return;
  }

  const targets = new Map<string, string | null>([[mediaKey, downloadId]]);
  pendingSidecarRestartResumableRefreshes.set(clientId, targets);

  void listResumableMediaDownloads({ clientId })
    .then((items) => {
      if (pendingSidecarRestartResumableRefreshes.get(clientId) !== targets) return;
      pendingSidecarRestartResumableRefreshes.delete(clientId);

      const resumableByKey = new Map(items.map((item) => [item.mediaKey, item]));
      let changed = false;
      for (const [targetMediaKey, targetDownloadId] of targets.entries()) {
        const current = storeEntries.get(targetMediaKey);
        if (
          !current
          || current.state !== "failed"
          || current.errorCode !== "sidecar_restarted"
          || current.downloadId !== targetDownloadId
        ) {
          continue;
        }
        const resumableItem = resumableByKey.get(targetMediaKey);
        if (!resumableItem) continue;
        writeStoreEntry(targetMediaKey, {
          ...current,
          bytesReceived: resumableItem.bytesReceived,
          resumable: true,
          totalBytes: resumableItem.totalBytes,
        });
        changed = true;
      }
      if (changed) notifyStoreListeners();
    })
    .catch(() => {
      if (pendingSidecarRestartResumableRefreshes.get(clientId) === targets) {
        pendingSidecarRestartResumableRefreshes.delete(clientId);
      }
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
  const preHydrationActiveDownloadIds = new Map<string, string | null>();
  for (const [key, entry] of storeEntries.entries()) {
    if (
      downloadKeyClientId(key) === clientId
      && isActiveDownloadState(entry.state)
      && entry.state !== "starting"
    ) {
      preHydrationActiveDownloadIds.set(key, entry.downloadId);
    }
  }
  void Promise.allSettled([
    listActiveMediaDownloads({ clientId }),
    listResumableMediaDownloads({ clientId }),
  ]).then(([activeResult, resumableResult]) => {
    if (!hydratedClients.has(clientId)) return;
    let changed = false;

    if (activeResult.status === "fulfilled") {
      const activeKeys = new Set(activeResult.value.map((item) => item.mediaKey));
      for (const [key, expectedDownloadId] of preHydrationActiveDownloadIds.entries()) {
        if (activeKeys.has(key)) continue;
        const existing = storeEntries.get(key);
        if (
          existing
          && isActiveDownloadState(existing.state)
          && existing.state !== "starting"
          && existing.downloadId === expectedDownloadId
        ) {
          storeEntries.delete(key);
          changed = true;
        }
      }

      for (const item of activeResult.value) {
        const existing = storeEntries.get(item.mediaKey);
        if (
          existing
          && existing.downloadId === item.downloadId
          && !isActiveDownloadState(existing.state)
        ) {
          continue;
        }
        writeStoreEntry(item.mediaKey, {
          bytesPerSecond: existing?.bytesPerSecond ?? null,
          bytesReceived: item.bytesReceived,
          completedStatus: existing?.completedStatus ?? null,
          downloadId: item.downloadId,
          errorCode: null,
          errorMessage: null,
          etaSeconds: existing?.etaSeconds ?? null,
          lastProgressAt: existing?.lastProgressAt ?? Date.now(),
          lastProgressBytes: item.bytesReceived,
          resumable: false,
          retryAfterMs: null,
          retryReadyAt: null,
          state: item.cancelling ? "cancelling" : item.phase,
          totalBytes: item.totalBytes,
        });
        changed = true;
      }
    }

    if (resumableResult.status === "fulfilled") {
      for (const item of resumableResult.value) {
        const existing = storeEntries.get(item.mediaKey);
        if (
          existing
          && (
            isActiveDownloadState(existing.state)
            || existing.state === "completed"
            || existing.state === "failed"
            || existing.state === "cancelled"
            || existing.completedStatus?.downloaded === true
          )
        ) {
          continue;
        }
        writeStoreEntry(item.mediaKey, {
          ...IDLE_ENTRY,
          bytesReceived: item.bytesReceived,
          completedStatus: existing?.completedStatus ?? null,
          resumable: true,
          state: "idle",
          totalBytes: item.totalBytes,
        });
        changed = true;
      }
    }

    if (activeResult.status === "rejected" || resumableResult.status === "rejected") {
      hydratedClients.delete(clientId);
    }

    if (changed) notifyStoreListeners();
  });
}

export function clearMediaDownloadsForClient(clientId: string): void {
  let changed = false;
  for (const key of Array.from(storeEntries.keys())) {
    if (downloadKeyClientId(key) === clientId) {
      storeEntries.delete(key);
      changed = true;
    }
  }
  hydratedClients.delete(clientId);
  pendingSidecarRestartResumableRefreshes.delete(clientId);
  if (changed) {
    notifyStoreListeners();
  }
}

function resetMediaDownloadStoreForWorkspaceSwitch(): void {
  storeEntries.clear();
  hydratedClients.clear();
  pendingSidecarRestartResumableRefreshes.clear();
  detachGlobalListenersIfUnused();
  notifyStoreListeners();
}

registerActiveWorkspaceResetter("media-downloads", resetMediaDownloadStoreForWorkspaceSwitch);

export function resetMediaDownloadStore(): void {
  storeEntries.clear();
  hydratedClients.clear();
  pendingSidecarRestartResumableRefreshes.clear();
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
  handleDiscardPartial: () => void;
  handleDownload: (options?: { discardPartial?: boolean; forceRedownload?: boolean; saveAs?: boolean }) => void;
  handleInvalidateDownloaded: () => void;
  handleOpenDownloaded: () => void;
  handlePrimaryAction: () => void;
  handleResume: () => void;
  handleRetry: () => void;
  handleSaveAs: () => void;
  handleShowDownloaded: (event?: MouseEvent<HTMLButtonElement>) => void;
  isBusy: boolean;
  isCancelling: boolean;
  isDiscardingPartial: boolean;
  isDownloading: boolean;
  isIndeterminate: boolean;
  isOpening: boolean;
  isResumable: boolean;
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
  const [isDiscardingPartial, setIsDiscardingPartial] = useState(false);
  const [openFailed, setOpenFailed] = useState(false);
  const [keyGenerationFailed, setKeyGenerationFailed] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const discardingPartialRef = useRef(false);

  const identity = mediaDownloadIdentity({ filename, size, sourceJson, url });
  const legacyIdentity = legacyMediaDownloadIdentity({ filename, size, sourceJson, url });
  const [resolved, setResolved] = useState<{
    clientId: string;
    identity: string;
    key: string;
    legacyKey: string;
  } | null>(null);
  const mediaKey = resolved?.clientId === clientId && resolved?.identity === identity ? resolved.key : null;
  const [storedStatus, setStoredStatus] = useState<{ key: string; status: DownloadedMediaStatus } | null>(null);
  const requestedKey = useRef<string | null>(null);
  const unavailable = !clientId || (!sourceJson && !isMxcUrl(url)) || keyGenerationFailed;

  const entry = useSyncExternalStore(
    subscribeMediaDownloadStore,
    () => getStoreEntry(mediaKey),
    () => IDLE_ENTRY,
  );

  const refreshDownloadStatus = useCallback(async (key: string, legacyKey?: string | null) => {
    let status: DownloadedMediaStatus;
    try {
      status = await getMediaDownloadStatus(key, legacyKey);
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
      void Promise.all([
        createMediaDownloadKey(clientId, identity),
        createMediaDownloadKey(clientId, legacyIdentity),
      ])
        .then(([key, legacyKey]) => {
          if (cancelled) return;
          requestedKey.current = key;
          setResolved({ clientId, identity, key, legacyKey });
          void refreshDownloadStatus(key, legacyKey);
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
  }, [clientId, identity, legacyIdentity, refreshDownloadStatus, sourceJson, url]);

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
  const isResumable = entry.resumable && !effectiveStoredStatus.downloaded && !isDownloading;

  const handleInvalidateDownloaded = useCallback(() => {
    if (!mediaKey || requestedKey.current !== mediaKey) return;
    setStoredStatus({ key: mediaKey, status: emptyDownloadedMediaStatus() });
    const existing = storeEntries.get(mediaKey);
    if (existing && (existing.completedStatus || existing.state === "completed")) {
      if (isActiveDownloadState(existing.state)) {
        setStoreEntry(mediaKey, { ...existing, completedStatus: null });
      } else {
        setStoreEntry(mediaKey, { ...existing, completedStatus: null, state: "idle" });
      }
    }
  }, [mediaKey]);

  const handleOpenDownloaded = useCallback(() => {
    if (!mediaKey || isOpening) return;
    setIsOpening(true);
    setOpenFailed(false);
    void openMediaDownload(mediaKey)
      .then((result) => {
        if (!result.ok && result.reason !== "cancelled") {
          if (result.reason === "missing") {
            handleInvalidateDownloaded();
          }
          setOpenFailed(true);
        }
      })
      .finally(() => setIsOpening(false));
  }, [handleInvalidateDownloaded, isOpening, mediaKey]);

  const handleShowDownloaded = useCallback((event?: MouseEvent<HTMLButtonElement>) => {
    event?.stopPropagation();
    if (!mediaKey) return;
    setOpenFailed(false);
    void showMediaDownload(mediaKey).then((result) => {
      if (!result.ok) {
        if (result.reason === "missing") {
          handleInvalidateDownloaded();
        }
        setOpenFailed(true);
      }
    });
  }, [handleInvalidateDownloaded, mediaKey]);

  const handleDownload = useCallback((options?: {
    discardPartial?: boolean;
    forceRedownload?: boolean;
    saveAs?: boolean;
  }) => {
    if (unavailable || !mediaKey || !clientId) return;
    const currentEntry = getStoreEntry(mediaKey);
    if (isActiveDownloadState(currentEntry.state)) return;
    if (currentEntry.retryReadyAt !== null && Date.now() < currentEntry.retryReadyAt) return;

    setOpenFailed(false);
    const safeName = sanitizeDownloadFilename(filename);
    const preservePartial = options?.discardPartial !== true && currentEntry.resumable;
    const preservedBytesReceived = preservePartial ? currentEntry.bytesReceived : 0;
    const preservedTotalBytes = preservePartial ? currentEntry.totalBytes : null;

    setStoreEntry(mediaKey, {
      ...IDLE_ENTRY,
      bytesReceived: preservedBytesReceived,
      completedStatus: currentEntry.completedStatus,
      resumable: preservePartial,
      state: "starting",
      totalBytes: preservedTotalBytes,
    });

    void startMediaDownload({
      clientId,
      discardPartial: options?.discardPartial,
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
            resumable: false,
            state: "completed",
          });
          return;
        }
        if (result.state === "cancelled") {
          if (latest.state === "starting") {
            if (options?.saveAs && preservePartial) {
              setStoreEntry(mediaKey, {
                ...IDLE_ENTRY,
                bytesReceived: preservedBytesReceived,
                completedStatus: latest.completedStatus,
                resumable: true,
                state: "idle",
                totalBytes: preservedTotalBytes,
              });
            } else {
              setStoreEntry(mediaKey, {
                ...IDLE_ENTRY,
                completedStatus: latest.completedStatus,
                resumable: false,
                state: options?.saveAs ? "idle" : "cancelled",
              });
            }
          }
          return;
        }
        if (result.state === "failed") {
          if (latest.state === "starting") {
            setStoreEntry(mediaKey, {
              ...IDLE_ENTRY,
              bytesReceived: preservePartial ? currentEntry.bytesReceived : 0,
              completedStatus: latest.completedStatus,
              downloadId: result.downloadId ?? null,
              errorCode: result.code ?? "internal",
              errorMessage: result.message ?? null,
              resumable: preservePartial,
              state: "failed",
              totalBytes: preservePartial ? currentEntry.totalBytes : null,
            });
          }
          return;
        }
        if (
          result.downloadId
          && latest.state === "starting"
        ) {
          const nextState: MediaDownloadState = result.progress?.phase ?? result.state;
          const nextBytesReceived = result.progress && result.progress.bytesReceived > 0
            ? result.progress.bytesReceived
            : latest.bytesReceived;
          setStoreEntry(mediaKey, {
            ...latest,
            bytesReceived: nextBytesReceived,
            downloadId: result.downloadId,
            resumable: false,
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
            bytesReceived: preservePartial ? currentEntry.bytesReceived : 0,
            completedStatus: latest.completedStatus,
            errorCode: "internal",
            errorMessage: null,
            resumable: preservePartial,
            state: "failed",
            totalBytes: preservePartial ? currentEntry.totalBytes : null,
          });
        }
      });
  }, [clientId, filename, mediaKey, sourceJson, unavailable, url]);

  const handleResume = useCallback(() => {
    handleDownload({ discardPartial: false, forceRedownload: false });
  }, [handleDownload]);

  const handleDiscardPartial = useCallback(() => {
    if (!clientId || !mediaKey || isDiscardingPartial || discardingPartialRef.current) return;
    const currentEntry = getStoreEntry(mediaKey);
    if (isActiveDownloadState(currentEntry.state)) return;

    discardingPartialRef.current = true;
    setIsDiscardingPartial(true);
    void discardResumableMediaDownload({ clientId, mediaKey })
      .then(() => {
        const latest = getStoreEntry(mediaKey);
        if (isActiveDownloadState(latest.state)) return;
        setStoreEntry(mediaKey, {
          ...IDLE_ENTRY,
          completedStatus: latest.completedStatus,
          resumable: false,
          state: "idle",
        });
      })
      .catch(() => undefined)
      .finally(() => {
        discardingPartialRef.current = false;
        setIsDiscardingPartial(false);
      });
  }, [clientId, isDiscardingPartial, mediaKey]);

  const handleSaveAs = useCallback(() => {
    handleDownload({ saveAs: true });
  }, [handleDownload]);

  const handleRetry = useCallback(() => {
    if (isResumable) {
      handleResume();
      return;
    }
    handleDownload({ forceRedownload: false });
  }, [handleDownload, handleResume, isResumable]);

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
              downloadId: targetDownloadId,
              resumable: false,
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
            downloadId: targetDownloadId,
            resumable: false,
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
    if (isResumable) {
      handleResume();
      return;
    }
    handleDownload();
  }, [effectiveStoredStatus.downloaded, handleDownload, handleOpenDownloaded, handleResume, isResumable]);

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
  } else if (isResumable && entry.totalBytes !== null && entry.totalBytes > 0) {
    downloadProgress = Math.min(1, Math.max(0, entry.bytesReceived / entry.totalBytes));
  }

  const showProgress = isDownloading;
  const progressPercent = Math.round(downloadProgress * 100);
  const isBusy = isDownloading || isOpening || isDiscardingPartial || (!unavailable && !mediaKey);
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
    handleDiscardPartial,
    handleDownload,
    handleInvalidateDownloaded,
    handleOpenDownloaded,
    handlePrimaryAction,
    handleResume,
    handleRetry,
    handleSaveAs,
    handleShowDownloaded,
    isBusy,
    isCancelling,
    isDiscardingPartial,
    isDownloading,
    isIndeterminate,
    isOpening,
    isResumable,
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
