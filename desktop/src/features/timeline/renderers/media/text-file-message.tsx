import { useMemo } from "react";
import {
  Download,
  ExternalLink,
  FolderDown,
  FolderOpen,
  Loader2,
  RotateCcw,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { highlightCode } from "../../rich-text/highlight";
import { CodeBlock } from "../text/code-block";
import {
  MediaDownloadErrorNotice,
  MediaDownloadProgressBar,
} from "./media-download-actions";
import {
  describeMediaDownloadAction,
  describeMediaDownloadStatus,
} from "./media-download-ui";
import { formatFileSize } from "./media-format";
import type { TextFilePreview } from "./text-file-preview";
import type { MediaDownloadController } from "./use-media-download";

export function TextFileMessage({
  filename,
  size,
  language,
  preview,
  download,
}: {
  filename: string;
  size: number | null;
  language: string;
  preview: TextFilePreview;
  download: MediaDownloadController;
}) {
  const { t } = useTranslation();
  const code = useMemo(() => highlightCode(preview.text, language), [language, preview.text]);
  const action = describeMediaDownloadAction(download, filename, t);
  const retryBlocked = (download.retryCountdownSeconds ?? 0) > 0;

  let ActionIcon = Download;
  if (download.isDownloading) {
    ActionIcon = Loader2;
  } else if (download.downloadStatus.downloaded) {
    ActionIcon = action.reveal ? FolderOpen : ExternalLink;
  } else if (action.isFailed) {
    ActionIcon = RotateCcw;
  }

  const primaryTooltip = download.isDownloading
    ? describeMediaDownloadStatus(download, t)
    : action.actionLabel;
  const primaryDisabled = download.isBusy || (action.isFailed && retryBlocked);
  const cancelLabel = t("downloads.actions.cancel", { defaultValue: "Cancel download" });
  const saveAsLabel = t("downloads.actions.saveAs", { defaultValue: "Save as…" });
  const showInFolderLabel = t("downloads.actions.showInFolder", { defaultValue: "Show in folder" });

  return (
    <div className="min-w-0 pt-1" data-text-file-preview="true">
      <CodeBlock
        code={code}
        filename={filename}
        sizeLabel={size === null ? undefined : formatFileSize(size)}
        actions={(
          <>
            <SimpleTooltip content={primaryTooltip}>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className="shrink-0 text-muted-foreground"
                aria-label={action.actionLabel}
                disabled={primaryDisabled}
                onClick={() => {
                  if (action.isFailed) {
                    download.handleRetry();
                  } else {
                    download.handlePrimaryAction();
                  }
                }}
              >
                <ActionIcon className={`h-3.5 w-3.5 ${download.isDownloading ? "animate-spin" : ""}`} aria-hidden="true" />
              </Button>
            </SimpleTooltip>
            {download.isDownloading && (
              <SimpleTooltip content={cancelLabel}>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  className="shrink-0 text-muted-foreground"
                  aria-label={cancelLabel}
                  data-media-download-cancel="true"
                  disabled={!action.canCancel}
                  onClick={download.handleCancel}
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              </SimpleTooltip>
            )}
            {!download.isDownloading && !download.unavailable && (
              <SimpleTooltip content={saveAsLabel}>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  className="shrink-0 text-muted-foreground"
                  aria-label={saveAsLabel}
                  data-media-save-as="true"
                  disabled={download.isBusy || retryBlocked}
                  onClick={download.handleSaveAs}
                >
                  <FolderDown className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              </SimpleTooltip>
            )}
            {action.showInFolder && (
              <SimpleTooltip content={showInFolderLabel}>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  className="shrink-0 text-muted-foreground"
                  aria-label={showInFolderLabel}
                  onClick={download.handleShowDownloaded}
                >
                  <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              </SimpleTooltip>
            )}
          </>
        )}
      />
      {download.showProgress && (
        <div className="pt-1">
          <MediaDownloadProgressBar download={download} />
        </div>
      )}
      {preview.truncated && (
        <p className="pt-1 text-xs text-muted-foreground">
          {t("timeline.media.file.previewTruncated", { defaultValue: "Preview truncated. Download the file to read it in full." })}
        </p>
      )}
      <MediaDownloadErrorNotice download={download} />
    </div>
  );
}
