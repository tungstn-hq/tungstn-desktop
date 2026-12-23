import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import {
  getMediaDownloadStatus,
  onMediaDownloadFinished,
  openMediaDownload,
  showMediaDownload,
} from "@/core/platform/media-downloads";
import { isMxcUrl } from "@/shared/media-thumbnail-cache-url";
import {
  createMediaDownloadKey,
  downloadMediaFile,
  emptyDownloadedMediaStatus,
  mediaDownloadIdentity,
  waitForMediaDownloadFinished,
  type DownloadedMediaStatus,
} from "./media-download-service";

export interface MediaDownloadController {
  downloadFailed: boolean;
  downloadProgress: number;
  downloadStatus: DownloadedMediaStatus;
  handleDownload: () => void;
  handleOpenDownloaded: () => void;
  handlePrimaryAction: () => void;
  handleShowDownloaded: (event?: MouseEvent<HTMLButtonElement>) => void;
  isBusy: boolean;
  isDownloading: boolean;
  isOpening: boolean;
  mediaKey: string | null;
  progressPercent: number;
  showProgress: boolean;
  statusReady: boolean;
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
  const [isDownloading, setIsDownloading] = useState(false);
  const [isOpening, setIsOpening] = useState(false);
  const [downloadFailed, setDownloadFailed] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState(0);
  const identity = mediaDownloadIdentity({ filename, size, sourceJson, url });
  const [resolved, setResolved] = useState<{ clientId: string; identity: string; key: string } | null>(null);
  const mediaKey = resolved?.clientId === clientId && resolved?.identity === identity ? resolved.key : null;
  const [storedStatus, setStoredStatus] = useState<{ key: string; status: DownloadedMediaStatus } | null>(null);
  const requestedKey = useRef<string | null>(null);
  const downloadStatus = mediaKey && storedStatus?.key === mediaKey ? storedStatus.status : emptyDownloadedMediaStatus();
  const progressResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const unavailable = !clientId || (!sourceJson && !isMxcUrl(url));

  const refreshDownloadStatus = useCallback(async (key: string) => {
    let status: DownloadedMediaStatus;
    try { status = await getMediaDownloadStatus(key); }
    catch { status = emptyDownloadedMediaStatus(); }
    if (requestedKey.current === key) setStoredStatus({ key, status: { ...status, localUrl: status.localUrl ?? null } });
  }, []);
  const statusReady = unavailable || Boolean(mediaKey && storedStatus?.key === mediaKey);

  useEffect(() => {
    let cancelled = false;
    requestedKey.current = null;
    setResolved(null);
    setStoredStatus(null);
    if (!unavailable && clientId) {
      void createMediaDownloadKey(clientId, identity).then((key) => {
        if (cancelled) return;
        requestedKey.current = key;
        setResolved({ clientId, identity, key });
        void refreshDownloadStatus(key);
      });
    }
    return () => { cancelled = true; requestedKey.current = null; };
  }, [clientId, identity, refreshDownloadStatus, unavailable]);

  useEffect(() => {
    if (!mediaKey) return undefined;
    return onMediaDownloadFinished((event) => {
      if (event.mediaKey !== mediaKey || event.state !== "completed") return;
      void refreshDownloadStatus(mediaKey);
    });
  }, [mediaKey, refreshDownloadStatus]);

  useEffect(() => {
    if (!isDownloading) return;
    const interval = setInterval(() => {
      setDownloadProgress((current) => {
        if (current >= 0.92) return current;
        return Math.min(
          0.92,
          current + Math.max((0.92 - current) * 0.14, 0.012),
        );
      });
    }, 250);
    return () => clearInterval(interval);
  }, [isDownloading]);

  useEffect(() => (
    () => {
      if (progressResetTimerRef.current) {
        clearTimeout(progressResetTimerRef.current);
      }
    }
  ), []);

  const handleOpenDownloaded = useCallback(() => {
    if (!mediaKey || isOpening) return;
    setIsOpening(true);
    setDownloadFailed(false);
    void openMediaDownload(mediaKey)
      .then((result) => {
        if (!result.ok && result.reason !== "cancelled") {
          if (requestedKey.current === mediaKey) setStoredStatus({ key: mediaKey, status: emptyDownloadedMediaStatus() });
          setDownloadFailed(true);
        }
      })
      .finally(() => setIsOpening(false));
  }, [isOpening, mediaKey]);

  const handleShowDownloaded = useCallback((event?: MouseEvent<HTMLButtonElement>) => {
    event?.stopPropagation();
    if (!mediaKey) return;
    setDownloadFailed(false);
    void showMediaDownload(mediaKey)
      .then((result) => {
        if (!result.ok) {
          if (requestedKey.current === mediaKey) setStoredStatus({ key: mediaKey, status: emptyDownloadedMediaStatus() });
          setDownloadFailed(true);
        }
      });
  }, [mediaKey]);

  const handleDownload = useCallback(() => {
    if (unavailable || isDownloading || !mediaKey) return;
    if (progressResetTimerRef.current) {
      clearTimeout(progressResetTimerRef.current);
      progressResetTimerRef.current = null;
    }
    setIsDownloading(true);
    setDownloadFailed(false);
    setDownloadProgress(0.08);
    void (async () => {
      const finished = waitForMediaDownloadFinished(mediaKey);
      try {
        await downloadMediaFile({ clientId, filename, mediaKey, sourceJson, url });
        const event = await finished.promise;
        if (event.state !== "completed") {
          throw new Error(`Download ${event.state}`);
        }
        await refreshDownloadStatus(mediaKey);
        setDownloadProgress(1);
        progressResetTimerRef.current = setTimeout(() => {
          setDownloadProgress(0);
          progressResetTimerRef.current = null;
        }, 700);
      } catch {
        finished.cancel();
        setDownloadProgress(0);
        setDownloadFailed(true);
      } finally {
        setIsDownloading(false);
      }
    })();
  }, [clientId, filename, isDownloading, mediaKey, refreshDownloadStatus, sourceJson, unavailable, url]);

  const handlePrimaryAction = useCallback(() => {
    if (downloadStatus.downloaded) {
      handleOpenDownloaded();
      return;
    }
    handleDownload();
  }, [downloadStatus.downloaded, handleDownload, handleOpenDownloaded]);

  const showProgress = isDownloading || downloadProgress > 0;
  const progressPercent = Math.round(downloadProgress * 100);
  const isBusy = isDownloading || isOpening || (!unavailable && !mediaKey);

  return {
    downloadFailed,
    downloadProgress,
    downloadStatus,
    handleDownload,
    handleOpenDownloaded,
    handlePrimaryAction,
    handleShowDownloaded,
    isBusy,
    isDownloading,
    isOpening,
    mediaKey,
    progressPercent,
    showProgress,
    statusReady,
    unavailable,
  };
}
