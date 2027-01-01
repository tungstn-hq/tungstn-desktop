import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { downloadKeyClientId } from "../../../../../electron/download-key";
import {
  canCopyMediaDownloadFile,
  copyMediaDownloadFile,
  isMediaDownloadCopyFileUnsupportedError,
  isMediaDownloadMissingError,
} from "@/core/platform/media-downloads";
import type { MediaDownloadController } from "./use-media-download";

export interface MediaDownloadFileCopyController {
  copied: boolean;
  handleCopyFile: () => void;
  isCopying: boolean;
}

interface UseMediaDownloadFileCopyOptions {
  clientId?: string | null;
  download: MediaDownloadController;
  feedbackMs?: number;
}

export function useMediaDownloadFileCopy({
  clientId,
  download,
  feedbackMs = 1600,
}: UseMediaDownloadFileCopyOptions): MediaDownloadFileCopyController | undefined {
  const { t } = useTranslation();
  const { handleInvalidateDownloaded, mediaKey } = download;
  const available = Boolean(
    canCopyMediaDownloadFile()
    && clientId
    && !download.unavailable
    && mediaKey
    && download.downloadStatus.downloaded
    && downloadKeyClientId(mediaKey) === clientId,
  );
  const scopeKey = JSON.stringify([
    clientId ?? null,
    mediaKey ?? null,
    download.downloadStatus.downloaded,
  ]);

  const [state, setState] = useState<{ scopeKey: string; isCopying: boolean; copied: boolean }>({
    scopeKey,
    isCopying: false,
    copied: false,
  });
  const requestRef = useRef(0);
  const inFlightRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    requestRef.current += 1;
    inFlightRef.current = false;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setState({ scopeKey, isCopying: false, copied: false });
    return () => {
      requestRef.current += 1;
      inFlightRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [scopeKey]);

  const handleCopyFile = useCallback(() => {
    if (!available || !clientId || !mediaKey || inFlightRef.current) return;
    const currentRequest = requestRef.current + 1;
    requestRef.current = currentRequest;
    inFlightRef.current = true;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setState({ scopeKey, isCopying: true, copied: false });

    void (async () => {
      try {
        await copyMediaDownloadFile({ clientId, mediaKey });
        if (requestRef.current !== currentRequest) return;
        setState({ scopeKey, isCopying: false, copied: true });
        timerRef.current = setTimeout(() => {
          if (requestRef.current !== currentRequest) return;
          setState({ scopeKey, isCopying: false, copied: false });
          timerRef.current = null;
        }, feedbackMs);
      } catch (error) {
        if (requestRef.current !== currentRequest) return;
        setState({ scopeKey, isCopying: false, copied: false });
        if (isMediaDownloadMissingError(error)) {
          handleInvalidateDownloaded();
          toast.error(
            t("downloads.errors.copyFileMissing", {
              defaultValue: "File is no longer available on disk.",
            }),
          );
        } else if (isMediaDownloadCopyFileUnsupportedError(error)) {
          toast.error(
            t("downloads.errors.copyFileUnsupported", {
              defaultValue: "Copying files to the clipboard is not supported on this platform.",
            }),
          );
        } else {
          toast.error(
            t("common.errors.copyFailed", {
              defaultValue: "Could not copy to clipboard. Please try again.",
            }),
          );
        }
      } finally {
        if (requestRef.current === currentRequest) {
          inFlightRef.current = false;
        }
      }
    })();
  }, [available, clientId, feedbackMs, handleInvalidateDownloaded, mediaKey, scopeKey, t]);

  if (!available) return undefined;

  const isCurrentScope = state.scopeKey === scopeKey;
  return {
    copied: isCurrentScope && state.copied,
    handleCopyFile,
    isCopying: isCurrentScope && state.isCopying,
  };
}
