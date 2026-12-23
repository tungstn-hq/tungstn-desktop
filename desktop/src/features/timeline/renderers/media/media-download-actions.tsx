import { revealDownloadOnly } from "@/core/platform/media-downloads";
import { useTranslation } from "react-i18next";
import {
  Download,
  ExternalLink,
  FolderOpen,
  Loader2,
} from "lucide-react";
import { MediaActionButton } from "./media-action-button";
import type { MediaDownloadController } from "./use-media-download";
import { SimpleTooltip } from "@/components/ui/tooltip";

export function MediaDownloadActions({
  actionDataAttributes,
  buttonClassName,
  download,
  folderDataAttributes,
}: {
  actionDataAttributes?: Record<string, string>;
  buttonClassName?: string;
  download: MediaDownloadController;
  folderDataAttributes?: Record<string, string>;
}) {
  const { t } = useTranslation();
  const reveal = download.downloadStatus.downloaded && revealDownloadOnly(download.downloadStatus.filename ?? "");
  const actionLabel = download.downloadStatus.downloaded
    ? reveal ? t("downloads.actions.showInFolder", { defaultValue: "Show in folder" }) : t("common.actions.open", { defaultValue: "Open" })
    : download.isDownloading
      ? t("downloads.actions.downloading", { defaultValue: "Downloading" })
      : t("common.actions.download", { defaultValue: "Download" });
  const ActionIcon = download.downloadStatus.downloaded
    ? reveal ? FolderOpen : ExternalLink
    : download.isDownloading
      ? Loader2
      : Download;
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      <SimpleTooltip content={actionLabel}>
        <MediaActionButton
          aria-label={actionLabel}
          className={buttonClassName}
          data-media-download-action="true"
          disabled={download.isBusy || download.unavailable}
          onClick={(event) => {
            event.stopPropagation();
            download.handlePrimaryAction();
          }}
          {...actionDataAttributes}
        >
          <ActionIcon
            className={download.isDownloading ? "h-4 w-4 animate-spin" : "h-4 w-4"}
            aria-hidden="true"
          />
        </MediaActionButton>
      </SimpleTooltip>
      {download.downloadStatus.downloaded && !reveal && (
        <SimpleTooltip content={t("downloads.actions.showInFolder", { defaultValue: "Show in folder" })}>
          <MediaActionButton
            aria-label={t("downloads.actions.showInFolder", { defaultValue: "Show in folder" })}
            className={buttonClassName}
            data-media-show-in-folder="true"
            onClick={download.handleShowDownloaded}
            {...folderDataAttributes}
          >
            <FolderOpen className="h-4 w-4" aria-hidden="true" />
          </MediaActionButton>
        </SimpleTooltip>
      )}
    </span>
  );
}
