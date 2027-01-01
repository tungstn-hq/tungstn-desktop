import {
  AudioLines,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FolderDown,
  FolderOpen,
  Loader2,
  Paperclip,
  Play,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { sanitizeDownloadFilename } from "@/core/platform/media-downloads";
import { cn } from "@/lib/utils";
import { AttachmentFilename } from "./attachment-filename";
import { isSendQueueLocalMediaUrl } from "./media-classification";
import {
  MediaDownloadErrorNotice,
  MediaDownloadProgressBar,
} from "./media-download-actions";
import { getMediaDownloadDragProps } from "./media-download-drag";
import {
  describeMediaDownloadAction,
  describeMediaDownloadStatus,
} from "./media-download-ui";
import { formatFileSize } from "./media-format";
import { textFileLanguage } from "./text-file-preview";
import { TextFileMessage } from "./text-file-message";
import { useMediaDownload } from "./use-media-download";
import { useMediaDownloadFileCopy } from "./use-media-download-file-copy";
import { useTextFilePreview } from "./use-text-file-preview";

const FILE_UNAVAILABLE_SHELL_CLASS_NAME = "inline-flex max-w-full items-center gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2 text-sm text-muted-foreground";
const FILE_MESSAGE_SHELL_CLASS_NAME = "group relative inline-flex min-w-0 max-w-full overflow-hidden rounded-lg border border-border bg-muted/50 text-sm text-foreground transition-none hover:border-primary/40 hover:bg-muted/70 sm:max-w-sm";
const FILE_PRIMARY_BUTTON_CLASS_NAME = "relative min-w-0 flex-1 justify-start gap-2 whitespace-normal rounded-none px-3 py-2 text-left hover:bg-transparent disabled:cursor-wait disabled:opacity-80";
const FILE_ACTION_BADGE_CLASS_NAME = "ml-1 inline-flex shrink-0 items-center gap-1 rounded-md bg-background/70 px-1.5 py-1 text-xs font-medium text-foreground/80 ring-1 ring-border/50 md:ml-2 md:px-2";
const FILE_SECONDARY_BUTTON_CLASS_NAME = "w-9 shrink-0 self-stretch rounded-none border-l border-border/70 text-muted-foreground hover:bg-background/60 hover:text-foreground";

export function FileMessage({
  clientId,
  body,
  url,
  sourceJson,
  size,
  previewMedia,
  mimeType,
  icon = "file",
}: {
  clientId?: string | null;
  body: string;
  url: string;
  sourceJson?: string | null;
  size: number | null;
  previewMedia: boolean;
  mimeType?: string | null;
  icon?: "audio" | "file";
}) {
  const { t } = useTranslation();
  const localSendQueueUrl = !sourceJson && isSendQueueLocalMediaUrl(url);
  const download = useMediaDownload({
    clientId,
    filename: body.trim() || "attachment",
    size,
    sourceJson,
    url: localSendQueueUrl ? "" : url,
  });
  const fileCopy = useMediaDownloadFileCopy({ clientId, download });
  const filename = sanitizeDownloadFilename(download.downloadStatus.filename ?? body);
  const MediaIcon = icon === "audio" ? AudioLines : Paperclip;
  const language = textFileLanguage(filename, mimeType);
  const textPreview = useTextFilePreview({
    clientId,
    enabled: previewMedia && icon === "file" && !localSendQueueUrl && language !== null,
    download,
    size,
    sourceJson,
    url,
  });

  if (textPreview && language) {
    return (
      <TextFileMessage
        key={sourceJson || url}
        clientId={clientId}
        filename={filename}
        size={size}
        language={language}
        preview={textPreview}
        download={download}
      />
    );
  }

  if (localSendQueueUrl) {
    const uploadingLabel = t("timeline.media.uploading", { defaultValue: "Uploading..." });
    return (
      <div className="pt-1">
        <div className={FILE_MESSAGE_SHELL_CLASS_NAME}>
          <Button
            type="button"
            variant="ghost"
            size="inline"
            className={FILE_PRIMARY_BUTTON_CLASS_NAME}
            disabled
          >
            <MediaIcon className="h-4 w-4 shrink-0 text-primary/85" aria-hidden="true" />
            <span className="flex min-w-0 flex-1 flex-col">
              <AttachmentFilename filename={filename} className="font-medium" />
              <span className="flex min-w-0 items-center gap-1 text-xs leading-4 text-muted-foreground">
                {size != null && <span className="shrink-0">{formatFileSize(size)}</span>}
                {size != null && <span className="shrink-0" aria-hidden="true">·</span>}
                <span className="min-w-0 truncate">{uploadingLabel}</span>
              </span>
            </span>
            <span className={FILE_ACTION_BADGE_CLASS_NAME}>
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              <span className="hidden md:inline">{uploadingLabel}</span>
            </span>
          </Button>
        </div>
      </div>
    );
  }

  if (download.unavailable) {
    return (
      <div className="pt-1">
        <div className={FILE_UNAVAILABLE_SHELL_CLASS_NAME}>
          <MediaIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
          <AttachmentFilename filename={filename} />
          {size != null && (
            <span className="shrink-0 text-xs">{formatFileSize(size)}</span>
          )}
        </div>
      </div>
    );
  }

  const action = describeMediaDownloadAction(download, filename, t);
  const statusLabel = describeMediaDownloadStatus(download, t);
  const retryBlocked = (download.retryCountdownSeconds ?? 0) > 0;

  let ActionIcon = Download;
  if (download.isDownloading) {
    ActionIcon = Loader2;
  } else if (download.downloadStatus.downloaded) {
    ActionIcon = action.reveal ? FolderOpen : CheckCircle2;
  } else if (action.isResumable) {
    ActionIcon = Play;
  } else if (action.isFailed) {
    ActionIcon = RotateCcw;
  }

  const cancelLabel = t("downloads.actions.cancel", { defaultValue: "Cancel download" });
  const discardLabel = t("downloads.actions.discardPartial", { defaultValue: "Discard partial download" });
  const saveAsLabel = t("downloads.actions.saveAs", { defaultValue: "Save as…" });
  const showInFolderLabel = t("downloads.actions.showInFolder", { defaultValue: "Show in folder" });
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
    "h-4 w-4",
    fileCopy?.isCopying && "animate-spin",
    fileCopy?.copied && "text-emerald-500",
  );
  const primaryDisabled =
    download.isBusy
    || download.isDiscardingPartial
    || ((action.isFailed || action.isResumable) && retryBlocked);
  const showPartialProgress =
    !download.showProgress
    && download.isResumable
    && download.totalBytes !== null
    && download.totalBytes > 0;
  const dragProps = getMediaDownloadDragProps({ clientId, download });

  return (
    <div className="pt-1">
      <div className={FILE_MESSAGE_SHELL_CLASS_NAME} {...dragProps}>
        <Button
          type="button"
          variant="ghost"
          size="inline"
          className={FILE_PRIMARY_BUTTON_CLASS_NAME}
          disabled={primaryDisabled}
          onClick={() => {
            if (action.isResumable) {
              download.handleResume();
            } else if (action.isFailed) {
              download.handleRetry();
            } else {
              download.handlePrimaryAction();
            }
          }}
        >
          <MediaIcon className="h-4 w-4 shrink-0 text-primary/85" aria-hidden="true" />
          <span className="flex min-w-0 flex-1 flex-col">
            <AttachmentFilename filename={filename} className="font-medium group-hover:text-primary group-hover:underline" />
            <span className="flex min-w-0 items-center gap-1 text-xs leading-4 text-muted-foreground">
              {size != null && <span className="shrink-0">{formatFileSize(size)}</span>}
              {size != null && <span className="shrink-0" aria-hidden="true">·</span>}
              <span className="min-w-0 truncate">{statusLabel}</span>
            </span>
          </span>
          <span className={FILE_ACTION_BADGE_CLASS_NAME}>
            <ActionIcon
              className={download.isDownloading ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"}
              aria-hidden="true"
            />
            <span className="hidden md:inline">{action.actionLabel}</span>
          </span>
          <MediaDownloadProgressBar
            className="absolute inset-x-0 bottom-0 h-0.5 overflow-hidden bg-primary/10"
            download={download}
          />
          {showPartialProgress && (
            <span
              aria-label={t("downloads.progressLabel", { defaultValue: "Download progress" })}
              aria-valuemax={100}
              aria-valuemin={0}
              aria-valuenow={download.progressPercent}
              className="absolute inset-x-0 bottom-0 block h-0.5 overflow-hidden bg-primary/10"
              data-file-download-partial-progress="true"
              role="progressbar"
            >
              <span
                className="block h-full origin-left bg-muted-foreground/45"
                style={{ transform: `scaleX(${download.downloadProgress})` }}
              />
            </span>
          )}
        </Button>
        {download.isDownloading && (
          <SimpleTooltip content={cancelLabel}>
            <Button
              type="button"
              variant="ghost"
              size="inline"
              className={FILE_SECONDARY_BUTTON_CLASS_NAME}
              aria-label={cancelLabel}
              data-media-download-cancel="true"
              disabled={!action.canCancel}
              onClick={download.handleCancel}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </Button>
          </SimpleTooltip>
        )}
        {download.isResumable && !download.isDownloading && (
          <SimpleTooltip content={discardLabel}>
            <Button
              type="button"
              variant="ghost"
              size="inline"
              className={FILE_SECONDARY_BUTTON_CLASS_NAME}
              aria-label={discardLabel}
              data-media-download-discard="true"
              disabled={download.isBusy || download.isDiscardingPartial}
              onClick={download.handleDiscardPartial}
            >
              <Trash2 className="h-4 w-4" aria-hidden="true" />
            </Button>
          </SimpleTooltip>
        )}
        {!download.isDownloading && (
          <SimpleTooltip content={saveAsLabel}>
            <Button
              type="button"
              variant="ghost"
              size="inline"
              className={FILE_SECONDARY_BUTTON_CLASS_NAME}
              aria-label={saveAsLabel}
              data-media-save-as="true"
              disabled={download.isBusy || download.isDiscardingPartial || retryBlocked}
              onClick={download.handleSaveAs}
            >
              <FolderDown className="h-4 w-4" aria-hidden="true" />
            </Button>
          </SimpleTooltip>
        )}
        {fileCopy && !download.isDownloading && (
          <SimpleTooltip content={copyFileLabel}>
            <Button
              type="button"
              variant="ghost"
              size="inline"
              className={FILE_SECONDARY_BUTTON_CLASS_NAME}
              aria-label={copyFileLabel}
              data-media-copy-file="true"
              disabled={fileCopy.isCopying || download.isBusy}
              onClick={fileCopy.handleCopyFile}
            >
              <CopyFileIcon className={copyFileIconClassName} aria-hidden="true" />
            </Button>
          </SimpleTooltip>
        )}
        {action.showInFolder && (
          <SimpleTooltip content={showInFolderLabel}>
            <Button
              type="button"
              variant="ghost"
              size="inline"
              className={FILE_SECONDARY_BUTTON_CLASS_NAME}
              aria-label={showInFolderLabel}
              onClick={download.handleShowDownloaded}
            >
              <FolderOpen className="h-4 w-4" aria-hidden="true" />
            </Button>
          </SimpleTooltip>
        )}
      </div>
      <MediaDownloadErrorNotice download={download} />
    </div>
  );
}
