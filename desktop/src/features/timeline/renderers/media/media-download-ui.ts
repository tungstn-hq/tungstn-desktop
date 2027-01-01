import type { TFunction } from "i18next";
import { revealDownloadOnly, type MediaDownloadErrorCode } from "@/core/platform/media-downloads";
import type { MediaDownloadController } from "./use-media-download";

export function formatTransferSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatTransferSpeed(bytesPerSecond: number): string {
  return `${formatTransferSize(Math.round(bytesPerSecond))}/s`;
}

export function formatTransferEta(etaSeconds: number): string {
  if (etaSeconds < 60) return `${etaSeconds}s`;
  const minutes = Math.floor(etaSeconds / 60);
  const seconds = etaSeconds % 60;
  if (minutes < 60) {
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

export function describeMediaDownloadError(
  errorCode: MediaDownloadErrorCode | null,
  retryCountdownSeconds: number | null,
  t: TFunction,
): string {
  switch (errorCode) {
    case "disk_full":
      return t("downloads.errors.diskFull", {
        defaultValue: "Not enough free disk space to save this file.",
      });
    case "not_found":
      return t("downloads.errors.notFound", {
        defaultValue: "This file is no longer available on the server.",
      });
    case "forbidden":
      return t("downloads.errors.forbidden", {
        defaultValue: "You do not have permission to download this file.",
      });
    case "session_invalidated":
      return t("downloads.errors.sessionInvalidated", {
        defaultValue: "Your session expired. Sign in again to download this file.",
      });
    case "rate_limited":
      if (retryCountdownSeconds !== null && retryCountdownSeconds > 0) {
        return t("downloads.errors.rateLimitedWait", {
          defaultValue: "Too many requests. Try again in {{seconds}}s.",
          seconds: retryCountdownSeconds,
        });
      }
      return t("downloads.errors.rateLimited", {
        defaultValue: "Too many requests. Please try again shortly.",
      });
    case "too_large":
      return t("downloads.errors.tooLarge", {
        defaultValue: "This file exceeds the maximum download size.",
      });
    case "stalled":
      return t("downloads.errors.stalled", {
        defaultValue: "Download timed out. Check your connection and try again.",
      });
    case "network":
      return t("downloads.errors.network", {
        defaultValue: "Network error while downloading. Please try again.",
      });
    case "integrity_mismatch":
      return t("downloads.errors.integrityMismatch", {
        defaultValue: "File verification failed. The download may be corrupted.",
      });
    case "unsupported_encryption":
      return t("downloads.errors.unsupportedEncryption", {
        defaultValue: "This encrypted file format is not supported.",
      });
    case "too_many_concurrent_downloads":
      return t("downloads.errors.tooManyConcurrent", {
        defaultValue: "Too many downloads are already running. Wait for one to finish.",
      });
    case "sidecar_restarted":
      return t("downloads.errors.sidecarRestarted", {
        defaultValue: "Download was interrupted because the background service restarted.",
      });
    case "publish_failed":
      return t("downloads.errors.publishFailed", {
        defaultValue: "Could not save the downloaded file to disk.",
      });
    case "invalid_source":
      return t("downloads.errors.invalidSource", {
        defaultValue: "This file link is invalid.",
      });
    default:
      return t("timeline.media.file.downloadFailed", {
        defaultValue: "Download failed.",
      });
  }
}

export function describeMediaDownloadStatus(
  download: MediaDownloadController,
  t: TFunction,
): string {
  if (!download.isDownloading && !download.downloadStatus.downloaded && download.isResumable) {
    if (download.totalBytes !== null && download.totalBytes > 0) {
      return t("downloads.status.pausedProgress", {
        defaultValue: "Paused · {{received}} / {{total}} ({{percent}}%)",
        percent: download.progressPercent,
        received: formatTransferSize(download.bytesReceived),
        total: formatTransferSize(download.totalBytes),
      });
    }
    if (download.bytesReceived > 0) {
      return t("downloads.status.pausedBytes", {
        defaultValue: "Paused · {{received}}",
        received: formatTransferSize(download.bytesReceived),
      });
    }
    return t("downloads.status.paused", { defaultValue: "Paused" });
  }

  switch (download.downloadState) {
    case "starting":
    case "queued":
      return t("downloads.status.queued", { defaultValue: "Queued..." });
    case "connecting":
      return t("downloads.status.connecting", { defaultValue: "Connecting..." });
    case "downloading": {
      if (!download.isIndeterminate && download.totalBytes !== null && download.totalBytes > 0) {
        const base = t("downloads.status.downloadingProgress", {
          defaultValue: "{{received}} / {{total}} ({{percent}}%)",
          percent: download.progressPercent,
          received: formatTransferSize(download.bytesReceived),
          total: formatTransferSize(download.totalBytes),
        });
        const details: string[] = [];
        if (download.bytesPerSecond !== null && download.bytesPerSecond > 0) {
          details.push(formatTransferSpeed(download.bytesPerSecond));
        }
        if (download.etaSeconds !== null && download.etaSeconds > 0) {
          details.push(formatTransferEta(download.etaSeconds));
        }
        return details.length > 0 ? `${base} · ${details.join(" · ")}` : base;
      }
      if (download.bytesReceived > 0) {
        return t("downloads.status.downloadingBytes", {
          defaultValue: "Downloading ({{received}})...",
          received: formatTransferSize(download.bytesReceived),
        });
      }
      return t("downloads.status.downloading", { defaultValue: "Downloading..." });
    }
    case "verifying":
      return t("downloads.status.verifying", { defaultValue: "Verifying..." });
    case "saving":
      return t("downloads.status.saving", { defaultValue: "Saving..." });
    case "cancelling":
      return t("downloads.status.cancelling", { defaultValue: "Cancelling..." });
    case "cancelled":
      return t("downloads.status.cancelled", { defaultValue: "Download cancelled" });
    case "failed":
      return t("downloads.status.failed", { defaultValue: "Download failed" });
    default:
      if (download.downloadStatus.downloaded) {
        return t("downloads.status.downloaded", { defaultValue: "Downloaded" });
      }
      return t("downloads.status.ready", { defaultValue: "Ready to download" });
  }
}

export function describeMediaDownloadAction(
  download: MediaDownloadController,
  filename: string,
  t: TFunction,
): {
  actionLabel: string;
  canCancel: boolean;
  isFailed: boolean;
  isResumable: boolean;
  reveal: boolean;
  showInFolder: boolean;
} {
  const downloaded = download.downloadStatus.downloaded;
  const reveal = downloaded && revealDownloadOnly(filename);

  if (download.isDownloading) {
    return {
      actionLabel: t("downloads.actions.downloading", { defaultValue: "Downloading" }),
      canCancel: Boolean(download.downloadId) && !download.isCancelling,
      isFailed: false,
      isResumable: false,
      reveal: false,
      showInFolder: false,
    };
  }

  if (downloaded) {
    return {
      actionLabel: reveal
        ? t("downloads.actions.showInFolder", { defaultValue: "Show in folder" })
        : t("common.actions.open", { defaultValue: "Open" }),
      canCancel: false,
      isFailed: false,
      isResumable: false,
      reveal,
      showInFolder: !reveal,
    };
  }

  if (download.isResumable) {
    return {
      actionLabel: describeResumeButtonLabel(download.retryCountdownSeconds, t),
      canCancel: false,
      isFailed: download.downloadState === "failed",
      isResumable: true,
      reveal: false,
      showInFolder: false,
    };
  }

  if (download.downloadState === "failed") {
    return {
      actionLabel: describeRetryButtonLabel(download.retryCountdownSeconds, t),
      canCancel: false,
      isFailed: true,
      isResumable: false,
      reveal: false,
      showInFolder: false,
    };
  }

  return {
    actionLabel: t("common.actions.download", { defaultValue: "Download" }),
    canCancel: false,
    isFailed: false,
    isResumable: false,
    reveal: false,
    showInFolder: false,
  };
}

export function describeResumeButtonLabel(
  retryCountdownSeconds: number | null,
  t: TFunction,
): string {
  if (retryCountdownSeconds !== null && retryCountdownSeconds > 0) {
    return t("downloads.actions.resumeWait", {
      defaultValue: "Resume ({{seconds}}s)",
      seconds: retryCountdownSeconds,
    });
  }
  return t("downloads.actions.resume", { defaultValue: "Resume" });
}

export function describeRetryButtonLabel(
  retryCountdownSeconds: number | null,
  t: TFunction,
): string {
  if (retryCountdownSeconds !== null && retryCountdownSeconds > 0) {
    return t("downloads.actions.retryWait", {
      defaultValue: "Retry ({{seconds}}s)",
      seconds: retryCountdownSeconds,
    });
  }
  return t("common.actions.retry", { defaultValue: "Retry" });
}
