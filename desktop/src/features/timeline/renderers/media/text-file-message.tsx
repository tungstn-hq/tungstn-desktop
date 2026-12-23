import { useMemo } from "react";
import { Download, ExternalLink, FolderOpen, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { highlightCode } from "../../rich-text/highlight";
import { CodeBlock } from "../text/code-block";
import { formatFileSize } from "./media-format";
import type { TextFilePreview } from "./text-file-preview";
import type { MediaDownloadController } from "./use-media-download";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { revealDownloadOnly } from "@/core/platform/media-downloads";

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
    const reveal = download.downloadStatus.downloaded && revealDownloadOnly(filename);
    let actionLabel: string = t("common.actions.download", { defaultValue: "Download" });
    let ActionIcon = Download;
    if (download.downloadStatus.downloaded) {
        actionLabel = reveal ? t("downloads.actions.showInFolder", { defaultValue: "Show in folder" })
            : t("common.actions.open", { defaultValue: "Open" });
        ActionIcon = reveal ? FolderOpen : ExternalLink;
    } else if (download.isDownloading) {
        actionLabel = t("downloads.actions.downloading", { defaultValue: "Downloading" });
        ActionIcon = Loader2;
    }

    return (
        <div className="min-w-0 pt-1" data-text-file-preview="true">
            <CodeBlock
                code={code}
                filename={filename}
                sizeLabel={size === null ? undefined : formatFileSize(size)}
                actions={(
                    <>
                        <SimpleTooltip content={actionLabel}>
                            <Button
                                type="button"
                                size="icon-sm"
                                variant="ghost"
                                className="shrink-0 text-muted-foreground"
                                aria-label={actionLabel}
                                disabled={download.isBusy}
                                onClick={download.handlePrimaryAction}
                            >
                                <ActionIcon className={`h-3.5 w-3.5 ${download.isDownloading ? "animate-spin" : ""}`} aria-hidden="true" />
                            </Button>
                        </SimpleTooltip>
                        {download.downloadStatus.downloaded && !reveal && (
                            <SimpleTooltip content={t("downloads.actions.showInFolder", { defaultValue: "Show in folder" })}>
                                <Button
                                    type="button"
                                    size="icon-sm"
                                    variant="ghost"
                                    className="shrink-0 text-muted-foreground"
                                    aria-label={t("downloads.actions.showInFolder", { defaultValue: "Show in folder" })}
                                    onClick={download.handleShowDownloaded}
                                >
                                    <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                                </Button>
                            </SimpleTooltip>
                        )}
                    </>
                )}
            />
            {preview.truncated && (
                <p className="pt-1 text-xs text-muted-foreground">
                    {t("timeline.media.file.previewTruncated", { defaultValue: "Preview truncated. Download the file to read it in full." })}
                </p>
            )}
            {download.downloadFailed && (
                <p className="pt-1 text-xs text-destructive">
                    {t("timeline.media.file.downloadFailed", { defaultValue: "Download failed." })}
                </p>
            )}
        </div>
    );
}
