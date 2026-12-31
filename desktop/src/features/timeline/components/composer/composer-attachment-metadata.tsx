import { ShieldAlert, ShieldCheck, ShieldMinus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { ImageMetadataRemoval } from "@/generated/bindings";
import { cn } from "@/lib/utils";
import type { PendingAttachment } from "./composer-attachments";

function MetadataSection({ title, details, empty }: { title: string; details: string; empty: string }) {
    return (
        <section className="mt-3 first:mt-0">
            <p className="font-medium">{title}</p>
            {details ? (
                <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-xs leading-relaxed [overflow-wrap:anywhere]">{details}</pre>
            ) : <p className="mt-1 text-muted-foreground">{empty}</p>}
        </section>
    );
}

function MetadataDetails({
    report,
    unchanged,
    uploaded,
}: {
    report: ImageMetadataRemoval | null | undefined;
    unchanged: boolean;
    uploaded: boolean;
}) {
    const { t } = useTranslation();
    const emptyRemoved = unchanged
        ? t("timeline.composer.attachments.metadataUnchanged", { defaultValue: "Nothing was stripped." })
        : t("timeline.composer.attachments.metadataEmpty", { defaultValue: "No removable metadata was found." });
    const gifDetails = uploaded
        ? t("timeline.composer.attachments.metadataGifDetails", {
            defaultValue: "Metadata stripping is not supported for GIFs. Uploaded unchanged.",
        })
        : t("timeline.composer.attachments.metadataGifPendingDetails", {
            defaultValue: "Metadata stripping is not supported for GIFs. Will be uploaded unchanged.",
        });
    return (
        <>
            {unchanged && <p className="mb-3">{gifDetails}</p>}
            {report && (
                <div className="max-h-72 overflow-y-auto">
                    <MetadataSection
                        title={t("timeline.composer.attachments.metadataRemoved", { count: report.removed_count, defaultValue: "Removed ({{count}})" })}
                        details={report.details}
                        empty={emptyRemoved}
                    />
                    <MetadataSection
                        title={t("timeline.composer.attachments.metadataRetained", { count: report.retained_count, defaultValue: "Kept ({{count}})" })}
                        details={report.retained_details}
                        empty={t("timeline.composer.attachments.metadataRetainedEmpty", { defaultValue: "No additional metadata was kept." })}
                    />
                </div>
            )}
            {report && !unchanged && report.retained_count > 0 && <p className="mt-2 text-muted-foreground">{t("timeline.composer.attachments.metadataRetainedReason", {
                defaultValue: "Display metadata is kept to preserve the image’s appearance.",
            })}</p>}
            {report && (report.truncated || report.retained_truncated) && <p className="mt-2 text-muted-foreground">{t("timeline.composer.attachments.metadataTruncated", {
                defaultValue: "Some large metadata values are shortened in this preview.",
            })}</p>}
        </>
    );
}

export function ComposerAttachmentMetadata({ attachment }: { attachment: PendingAttachment }) {
    const { t } = useTranslation();
    if (
        attachment.status === "preparing"
        || attachment.status === "uploading"
        || attachment.status === "error"
    ) {
        return null;
    }

    const isUploaded = attachment.status === "uploaded";
    if (attachment.metadataStrippingSkipped) {
        const skippedDetails = isUploaded
            ? t("timeline.composer.attachments.metadataSkippedDetails", {
                defaultValue: "Uploaded without removing image metadata.",
            })
            : t("timeline.composer.attachments.metadataSkippedPendingDetails", {
                defaultValue: "Will be uploaded without removing image metadata.",
            });
        return (
            <Tooltip disableHoverableContent={false}>
                <TooltipTrigger asChild>
                    <Button
                        type="button"
                        variant="link"
                        size="inline"
                        className="group mt-1 w-fit max-w-full items-start justify-start gap-1 whitespace-normal text-left text-xs font-normal leading-4 text-muted-foreground hover:text-foreground hover:no-underline"
                    >
                        <ShieldAlert className="mt-0.5 h-3 w-3 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                        <span className="underline-offset-4 group-hover:underline">
                            {t("timeline.composer.attachments.metadataNotRemoved", { defaultValue: "Metadata not removed" })}
                        </span>
                    </Button>
                </TooltipTrigger>
                <TooltipContent side="top" align="start" className="block max-w-[min(32rem,calc(100vw-2rem))] p-3 text-left">
                    <p>{skippedDetails}</p>
                </TooltipContent>
            </Tooltip>
        );
    }

    const mimeType = attachment.uploaded?.mime_type ?? attachment.prepared?.mime_type;
    const report = attachment.uploaded?.metadata_removal ?? attachment.prepared?.metadata_removal;
    const unchangedGif = mimeType === "image/gif";
    if (!report && !unchangedGif) return null;
    const Icon = unchangedGif ? ShieldMinus : ShieldCheck;

    return (
        <Tooltip disableHoverableContent={false}>
            <TooltipTrigger asChild>
                <Button
                    type="button"
                    variant="link"
                    size="inline"
                    className="group mt-1 w-fit max-w-full items-start justify-start gap-1 whitespace-normal text-left text-xs font-normal leading-4 text-muted-foreground hover:text-foreground hover:no-underline"
                >
                    <Icon className={cn("mt-0.5 h-3 w-3 shrink-0", unchangedGif ? "text-muted-foreground" : "text-success")} aria-hidden="true" />
                    <span className="underline-offset-4 group-hover:underline">
                        {t("timeline.composer.attachments.metadataReview", { defaultValue: "Review metadata" })}
                    </span>
                </Button>
            </TooltipTrigger>
            <TooltipContent side="top" align="start" className="block max-w-[min(32rem,calc(100vw-2rem))] p-3 text-left">
                <MetadataDetails report={report} unchanged={unchangedGif} uploaded={isUploaded} />
            </TooltipContent>
        </Tooltip>
    );
}
