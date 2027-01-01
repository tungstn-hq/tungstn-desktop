import { useTranslation } from "react-i18next";
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  FolderDown,
  FolderOpen,
  Loader2,
  Play,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { MediaActionButton, type MediaActionButtonSize } from "./media-action-button";
import {
  describeMediaDownloadAction,
  describeMediaDownloadError,
  describeMediaDownloadStatus,
  describeResumeButtonLabel,
  describeRetryButtonLabel,
} from "./media-download-ui";
import type { MediaDownloadController } from "./use-media-download";
import { useMediaDownloadFileCopy } from "./use-media-download-file-copy";

export function MediaDownloadProgressBar({
  className,
  download,
}: {
  className?: string;
  download: MediaDownloadController;
}) {
  const { t } = useTranslation();
  if (!download.showProgress) return null;

  return (
    <span
      aria-label={t("downloads.progressLabel", { defaultValue: "Download progress" })}
      aria-valuemax={100}
      aria-valuemin={0}
      aria-valuenow={download.isIndeterminate ? undefined : download.progressPercent}
      className={className ?? "block h-1 w-full overflow-hidden rounded-full bg-primary/15"}
      data-file-download-progress="true"
      data-file-download-progress-indeterminate={download.isIndeterminate ? "true" : undefined}
      role="progressbar"
    >
      {download.isIndeterminate ? (
        <span className="block h-full w-1/2 animate-pulse rounded-full bg-primary/50" />
      ) : (
        <span
          className="block h-full origin-left bg-primary/60 transition-transform duration-200"
          style={{ transform: `scaleX(${download.downloadProgress})` }}
        />
      )}
    </span>
  );
}

export function MediaDownloadErrorNotice({
  className,
  download,
}: {
  className?: string;
  download: MediaDownloadController;
}) {
  const { t } = useTranslation();
  if (!download.downloadFailed) return null;

  const message = describeMediaDownloadError(
    download.errorCode,
    download.retryCountdownSeconds,
    t,
  );
  const actionDisabled =
    (download.retryCountdownSeconds ?? 0) > 0
    || download.isBusy
    || download.isDiscardingPartial
    || download.unavailable;
  const discardDisabled = download.isBusy || download.isDiscardingPartial;

  return (
    <div
      className={cn("flex flex-wrap items-center gap-2 pt-1 text-xs text-destructive", className)}
      data-media-download-error="true"
    >
      <span>{message}</span>
      {download.downloadState === "failed" && !download.isResumable && (
        <Button
          type="button"
          variant="ghost"
          size="inline"
          className="h-auto px-1 py-0 text-xs font-medium underline"
          data-media-download-retry="true"
          disabled={actionDisabled}
          onClick={download.handleRetry}
        >
          {describeRetryButtonLabel(download.retryCountdownSeconds, t)}
        </Button>
      )}
      {download.downloadState === "failed" && download.isResumable && (
        <>
          <Button
            type="button"
            variant="ghost"
            size="inline"
            className="h-auto px-1 py-0 text-xs font-medium underline"
            data-media-download-resume="true"
            disabled={actionDisabled}
            onClick={download.handleResume}
          >
            {describeResumeButtonLabel(download.retryCountdownSeconds, t)}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="inline"
            className="h-auto px-1 py-0 text-xs font-medium text-muted-foreground underline hover:text-foreground"
            data-media-download-discard="true"
            disabled={discardDisabled}
            onClick={download.handleDiscardPartial}
          >
            {t("downloads.actions.discardPartialShort", { defaultValue: "Discard partial" })}
          </Button>
        </>
      )}
    </div>
  );
}

export function MediaDownloadActions({
  actionDataAttributes,
  buttonClassName,
  cancelDataAttributes,
  className,
  clientId,
  copyFileDataAttributes,
  discardDataAttributes,
  download,
  filename,
  folderDataAttributes,
  saveAsDataAttributes,
  showCopyFile = true,
  showSaveAs = true,
  size = "icon-md",
}: {
  actionDataAttributes?: Record<string, string>;
  buttonClassName?: string;
  cancelDataAttributes?: Record<string, string>;
  className?: string;
  clientId?: string | null;
  copyFileDataAttributes?: Record<string, string>;
  discardDataAttributes?: Record<string, string>;
  download: MediaDownloadController;
  filename?: string;
  folderDataAttributes?: Record<string, string>;
  saveAsDataAttributes?: Record<string, string>;
  showCopyFile?: boolean;
  showSaveAs?: boolean;
  size?: MediaActionButtonSize;
}) {
  const { t } = useTranslation();
  const fileCopy = useMediaDownloadFileCopy({
    clientId: showCopyFile ? clientId : null,
    download,
  });
  const resolvedFilename = download.downloadStatus.filename || filename || "";
  const action = describeMediaDownloadAction(download, resolvedFilename, t);
  const retryBlocked = (download.retryCountdownSeconds ?? 0) > 0;
  const iconSizeClassName = size === "icon-sm" ? "h-3.5 w-3.5" : "h-4 w-4";

  let ActionIcon = Download;
  if (download.isDownloading) {
    ActionIcon = Loader2;
  } else if (download.downloadStatus.downloaded) {
    ActionIcon = action.reveal ? FolderOpen : ExternalLink;
  } else if (action.isResumable) {
    ActionIcon = Play;
  } else if (action.isFailed) {
    ActionIcon = RotateCcw;
  }

  let copyFileLabel: string = t("downloads.actions.copyFile", { defaultValue: "Copy file" });
  let CopyFileIcon = Copy;
  if (fileCopy?.isCopying) {
    copyFileLabel = t("downloads.actions.copyingFile", { defaultValue: "Copying file..." });
    CopyFileIcon = Loader2;
  } else if (fileCopy?.copied) {
    copyFileLabel = t("common.status.copiedToClipboard", { defaultValue: "Copied to clipboard" });
    CopyFileIcon = Check;
  }
  const copyFileIconClassName = cn(
    iconSizeClassName,
    fileCopy?.isCopying && "animate-spin",
    fileCopy?.copied && "text-emerald-500",
  );

  const primaryTooltip = download.isDownloading
    ? describeMediaDownloadStatus(download, t)
    : action.actionLabel;
  const primaryDisabled =
    download.isBusy
    || download.isDiscardingPartial
    || download.unavailable
    || ((action.isFailed || action.isResumable) && retryBlocked);
  const cancelLabel = t("downloads.actions.cancel", { defaultValue: "Cancel download" });
  const discardLabel = t("downloads.actions.discardPartial", { defaultValue: "Discard partial download" });
  const saveAsLabel = t("downloads.actions.saveAs", { defaultValue: "Save as…" });
  const showInFolderLabel = t("downloads.actions.showInFolder", { defaultValue: "Show in folder" });
  const showDiscard = action.isResumable && !download.unavailable;

  return (
    <span className={cn("inline-flex shrink-0 items-center gap-1", className)}>
      <SimpleTooltip content={primaryTooltip}>
        <MediaActionButton
          aria-label={action.actionLabel}
          className={buttonClassName}
          data-media-download-action="true"
          disabled={primaryDisabled}
          size={size}
          onClick={(event) => {
            event.stopPropagation();
            if (action.isResumable) {
              download.handleResume();
            } else if (action.isFailed) {
              download.handleRetry();
            } else {
              download.handlePrimaryAction();
            }
          }}
          {...actionDataAttributes}
        >
          <ActionIcon
            className={download.isDownloading ? `${iconSizeClassName} animate-spin` : iconSizeClassName}
            aria-hidden="true"
          />
        </MediaActionButton>
      </SimpleTooltip>
      {download.isDownloading && (
        <SimpleTooltip content={cancelLabel}>
          <MediaActionButton
            aria-label={cancelLabel}
            className={buttonClassName}
            data-media-download-cancel="true"
            disabled={!action.canCancel}
            size={size}
            onClick={(event) => {
              event.stopPropagation();
              download.handleCancel();
            }}
            {...cancelDataAttributes}
          >
            <X className={iconSizeClassName} aria-hidden="true" />
          </MediaActionButton>
        </SimpleTooltip>
      )}
      {showDiscard && (
        <SimpleTooltip content={discardLabel}>
          <MediaActionButton
            aria-label={discardLabel}
            className={buttonClassName}
            data-media-download-discard="true"
            disabled={download.isBusy || download.isDiscardingPartial}
            size={size}
            onClick={(event) => {
              event.stopPropagation();
              download.handleDiscardPartial();
            }}
            {...discardDataAttributes}
          >
            <Trash2 className={iconSizeClassName} aria-hidden="true" />
          </MediaActionButton>
        </SimpleTooltip>
      )}
      {showSaveAs && !download.isDownloading && !download.unavailable && (
        <SimpleTooltip content={saveAsLabel}>
          <MediaActionButton
            aria-label={saveAsLabel}
            className={buttonClassName}
            data-media-save-as="true"
            disabled={download.isBusy || download.isDiscardingPartial || retryBlocked}
            size={size}
            onClick={(event) => {
              event.stopPropagation();
              download.handleSaveAs();
            }}
            {...saveAsDataAttributes}
          >
            <FolderDown className={iconSizeClassName} aria-hidden="true" />
          </MediaActionButton>
        </SimpleTooltip>
      )}
      {fileCopy && !download.isDownloading && (
        <SimpleTooltip content={copyFileLabel}>
          <MediaActionButton
            aria-label={copyFileLabel}
            className={buttonClassName}
            data-media-copy-file="true"
            disabled={fileCopy.isCopying || download.isBusy}
            size={size}
            onClick={(event) => {
              event.stopPropagation();
              fileCopy.handleCopyFile();
            }}
            {...copyFileDataAttributes}
          >
            <CopyFileIcon className={copyFileIconClassName} aria-hidden="true" />
          </MediaActionButton>
        </SimpleTooltip>
      )}
      {action.showInFolder && (
        <SimpleTooltip content={showInFolderLabel}>
          <MediaActionButton
            aria-label={showInFolderLabel}
            className={buttonClassName}
            data-media-show-in-folder="true"
            size={size}
            onClick={(event) => {
              event.stopPropagation();
              download.handleShowDownloaded(event);
            }}
            {...folderDataAttributes}
          >
            <FolderOpen className={iconSizeClassName} aria-hidden="true" />
          </MediaActionButton>
        </SimpleTooltip>
      )}
    </span>
  );
}
