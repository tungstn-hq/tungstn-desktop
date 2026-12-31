import type { TFunction } from "i18next";
import { AlertCircle, AudioLines, Check, FileText, ImageIcon, Loader2, Paperclip, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, type ButtonProps } from "@/components/ui/button";
import { SimpleTooltip, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { ComposerAttachmentMetadata } from "./composer-attachment-metadata";
import {
    attachmentUploadPercent,
    formatAttachmentSize,
    isAudioAttachment,
    type PendingAttachment,
} from "./composer-attachments";

interface ComposerAttachmentTrayState {
    attachments: PendingAttachment[];
    isSending: boolean;
    canCancelUpload?: boolean;
    canRetry?: boolean;
}

interface ComposerAttachmentTrayActions {
    onClearPreview: (id: string) => void;
    onRemove: (id: string) => void;
    onRetryUpload: (id: string) => void;
    onUploadWithoutMetadataStripping?: (id: string) => void;
}

type ComposerAttachmentActionButtonProps = Omit<
    ButtonProps,
    "asChild" | "size" | "variant"
>;

function ComposerAttachmentActionButton({
    className,
    type = "button",
    ...props
}: ComposerAttachmentActionButtonProps) {
    return (
        <Button
            type={type}
            variant="ghost"
            size="icon-xs"
            className={`absolute top-1.5 right-1.5 text-muted-foreground hover:text-foreground disabled:cursor-wait ${className ?? ""}`}
            {...props}
        />
    );
}

function aggregateUploadPercent(attachments: PendingAttachment[]): number | null {
    let totalBytes = 0;
    let transferredBytes = 0;
    let hasDeterminate = false;

    for (const attachment of attachments) {
        if (attachment.status === "uploaded") {
            totalBytes += attachment.file.size;
            transferredBytes += attachment.file.size;
            continue;
        }
        if (attachment.status !== "uploading") continue;
        const progress = attachment.progress;
        const percent = attachmentUploadPercent(progress);
        if (percent === null || !progress) continue;
        hasDeterminate = true;
        totalBytes += progress.totalBytes;
        transferredBytes += Math.min(progress.bytesSent, progress.totalBytes);
    }

    if (!hasDeterminate || totalBytes <= 0) return null;
    return Math.min(100, Math.max(0, Math.round((transferredBytes / totalBytes) * 100)));
}

function hasReviewableMetadata(attachment: PendingAttachment): boolean {
    if (attachment.status === "uploaded") return true;
    if (attachment.status !== "selected") return false;
    return Boolean(attachment.prepared?.metadata_removal)
        || attachment.prepared?.mime_type === "image/gif"
        || Boolean(attachment.metadataStrippingSkipped);
}

function attachmentTrayStatus(
    state: ComposerAttachmentTrayState,
    preparingCount: number,
    uploadingCount: number,
    failedCount: number,
    t: TFunction,
): string {
    if (uploadingCount > 0) {
        const percent = aggregateUploadPercent(state.attachments);
        if (percent !== null) {
            if (state.attachments.length > 1) {
                return t("timeline.composer.attachments.uploadingCountPercent", {
                    count: uploadingCount,
                    percent,
                    defaultValue: "Uploading {{count}} · {{percent}}%",
                });
            }
            return t("timeline.composer.attachments.uploadingPercent", {
                percent,
                defaultValue: "Uploading {{percent}}%",
            });
        }
        return t("timeline.composer.attachments.uploading", { defaultValue: "Uploading..." });
    }
    if (preparingCount > 0) {
        return t("timeline.composer.attachments.itemPreparing", { defaultValue: "Preparing..." });
    }
    if (state.isSending) return t("timeline.composer.actions.sending", { defaultValue: "Sending" });
    if (state.attachments.some((attachment) => attachment.errorCode === "send_failed")) {
        return t("timeline.thread.fileNotSent", { defaultValue: "File not sent" });
    }
    if (failedCount > 0) {
        const allPrepareFailed = state.attachments
            .filter((attachment) => attachment.status === "error")
            .every((attachment) => attachment.errorStage === "prepare");
        if (allPrepareFailed) {
            return t("timeline.composer.attachments.prepareFailed", { defaultValue: "Preparation failed" });
        }
        return t("timeline.composer.attachments.failed", { defaultValue: "Upload failed" });
    }
    if (state.attachments.some(hasReviewableMetadata)) {
        return t("timeline.composer.attachments.review", { defaultValue: "Review before sending" });
    }
    return t("timeline.composer.attachments.readyToSend", { defaultValue: "Ready to send" });
}

function attachmentStatusText(
    attachment: PendingAttachment,
    state: ComposerAttachmentTrayState,
    t: TFunction,
): string {
    if (attachment.status === "preparing") {
        const progress = attachment.progress;
        const percent = attachmentUploadPercent(progress);
        if (progress?.phase === "staging") {
            return percent !== null
                ? t("timeline.composer.attachments.itemStagingPercent", { percent, defaultValue: "Staging… {{percent}}%" })
                : t("timeline.composer.attachments.itemStaging", { defaultValue: "Staging..." });
        }
        return t("timeline.composer.attachments.itemPreparing", { defaultValue: "Preparing..." });
    }
    if (attachment.status === "uploading") {
        const progress = attachment.progress;
        const percent = attachmentUploadPercent(progress);
        if (progress?.phase === "staging") {
            return percent !== null
                ? t("timeline.composer.attachments.itemStagingPercent", { percent, defaultValue: "Staging… {{percent}}%" })
                : t("timeline.composer.attachments.itemStaging", { defaultValue: "Staging..." });
        }
        if (progress?.phase === "preparing") {
            return t("timeline.composer.attachments.itemPreparing", { defaultValue: "Preparing..." });
        }
        if (progress?.phase === "encrypting") {
            return percent !== null
                ? t("timeline.composer.attachments.itemEncryptingPercent", { percent, defaultValue: "Encrypting… {{percent}}%" })
                : t("timeline.composer.attachments.itemEncrypting", { defaultValue: "Encrypting..." });
        }
        if (progress?.phase === "uploading" && percent !== null) {
            return t("timeline.composer.attachments.itemUploadingPercent", { percent, defaultValue: "Uploading… {{percent}}%" });
        }
        return t("timeline.composer.attachments.itemUploading", { defaultValue: "Uploading..." });
    }
    if (attachment.status === "error") {
        return attachment.errorLabel ?? t("timeline.composer.attachments.itemFailed", { defaultValue: "Failed" });
    }
    if (attachment.status === "uploaded") {
        if (attachment.progress?.phase === "sending" || state.isSending) {
            return t("timeline.composer.actions.sending", { defaultValue: "Sending" });
        }
        return t("timeline.composer.attachments.itemReady", { defaultValue: "Ready" });
    }
    return t("timeline.composer.attachments.itemStaged", { defaultValue: "Ready to send" });
}

function isPreparedImageReady(attachment: PendingAttachment): boolean {
    if (attachment.status !== "selected") return false;
    return Boolean(attachment.prepared?.metadata_removal)
        || attachment.prepared?.mime_type === "image/gif";
}

function attachmentStatusClassName(attachment: PendingAttachment, isSending: boolean): string {
    if (attachment.status === "error") return "text-destructive";
    if (attachment.status === "preparing" || attachment.status === "uploading") return "text-primary";
    if (
        (attachment.status === "uploaded" && !isSending && attachment.progress?.phase !== "sending")
        || isPreparedImageReady(attachment)
    ) {
        return "text-emerald-600 dark:text-emerald-400";
    }
    return "text-muted-foreground";
}

function attachmentSizeText(attachment: PendingAttachment): string {
    const progress = attachment.progress;
    if (
        (attachment.status === "uploading" || attachment.status === "preparing")
        && progress
        && progress.totalBytes > 0
        && (progress.phase === "staging" || progress.phase === "encrypting" || progress.phase === "uploading")
    ) {
        return `${formatAttachmentSize(progress.bytesSent)} / ${formatAttachmentSize(progress.totalBytes)}`;
    }
    if (attachment.status === "uploaded" && attachment.uploaded) {
        return formatAttachmentSize(attachment.uploaded.size);
    }
    if (attachment.status === "selected" && attachment.prepared) {
        return formatAttachmentSize(attachment.prepared.size);
    }
    return formatAttachmentSize(attachment.file.size);
}

function attachmentRetryTooltip(attachment: PendingAttachment, t: TFunction): string {
    if (attachment.errorCode === "send_failed") {
        return t("timeline.thread.retryFile", { defaultValue: "Retry sending file" });
    }
    if (attachment.errorStage === "prepare") {
        return t("timeline.composer.attachments.retryPrepare", { defaultValue: "Retry preparation" });
    }
    return t("timeline.composer.attachments.retry", { defaultValue: "Retry upload" });
}

function attachmentHeaderIcon(
    preparingCount: number,
    uploadingCount: number,
    isSending: boolean,
    failedCount: number,
) {
    if (preparingCount > 0 || uploadingCount > 0 || isSending) {
        return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" aria-hidden="true" />;
    }
    if (failedCount > 0) {
        return <AlertCircle className="h-3.5 w-3.5 shrink-0 text-destructive" aria-hidden="true" />;
    }
    return <Paperclip className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
}

export function ComposerAttachmentTray({
    actions,
    state,
}: {
    actions: ComposerAttachmentTrayActions;
    state: ComposerAttachmentTrayState;
}) {
    const { t } = useTranslation();

    if (state.attachments.length === 0) return null;

    const preparingCount = state.attachments.filter((attachment) => attachment.status === "preparing").length;
    const uploadingCount = state.attachments.filter((attachment) => attachment.status === "uploading").length;
    const failedCount = state.attachments.filter((attachment) => attachment.status === "error").length;
    const headerIcon = attachmentHeaderIcon(preparingCount, uploadingCount, state.isSending, failedCount);
    const headerStatus = attachmentTrayStatus(state, preparingCount, uploadingCount, failedCount, t);

    return (
        <TooltipProvider>
        <div className="mb-2 rounded-xl border border-border bg-card/95 p-2.5 shadow-sm">
            <div className="mb-2 flex items-center justify-between gap-2 px-0.5">
                <div className="flex min-w-0 items-center gap-2 text-xs font-medium text-muted-foreground">
                    {headerIcon}
                    <span className="truncate">
                        {state.attachments.length === 1
                            ? t("timeline.composer.attachments.one", { defaultValue: "1 attachment" })
                            : t("timeline.composer.attachments.readyMany", {
                                count: state.attachments.length,
                                defaultValue: "{{count}} attachments",
                            })}
                    </span>
                </div>
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {headerStatus}
                </span>
            </div>
            <div className="flex gap-2.5 overflow-x-auto">
                {state.attachments.map((attachment) => {
                    const displayName = attachment.file.name.trim() || "attachment";
                    const isImage = Boolean(attachment.previewUrl);
                    const hasImageDetails = isImage || Boolean(attachment.uploaded?.metadata_removal)
                        || attachment.uploaded?.mime_type === "image/gif"
                        || Boolean(attachment.prepared?.metadata_removal)
                        || attachment.prepared?.mime_type === "image/gif"
                        || Boolean(attachment.canSendWithoutMetadata)
                        || Boolean(attachment.metadataStrippingSkipped);
                    const isAudio = isAudioAttachment(attachment.file);
                    const FallbackIcon = isAudio ? AudioLines : FileText;
                    const isPreparingItem = attachment.status === "preparing";
                    const isUploadingItem = attachment.status === "uploading";
                    const isSendingItem = attachment.progress?.phase === "sending"
                        || (attachment.status === "uploaded" && state.isSending);
                    const isBusyItem = isPreparingItem || isUploadingItem || isSendingItem;
                    const showProgressBar = isBusyItem;
                    const percent = isSendingItem ? 100 : attachmentUploadPercent(attachment.progress);
                    const statusText = attachmentStatusText(attachment, state, t);
                    const canRetryUpload = attachment.status === "error" && attachment.errorCode !== "too_large"
                        && attachment.errorCode !== "unsupported" && state.canRetry !== false;
                    const canSendAnyway = attachment.status === "error"
                        && Boolean(attachment.canSendWithoutMetadata)
                        && Boolean(actions.onUploadWithoutMetadataStripping);
                    const retryTooltip = attachmentRetryTooltip(attachment, t);
                    const statusClassName = attachmentStatusClassName(attachment, state.isSending);
                    const removeTooltip = isUploadingItem && state.canCancelUpload
                        ? t("timeline.composer.attachments.cancelUpload", { defaultValue: "Cancel upload" })
                        : t("timeline.composer.attachments.remove", { defaultValue: "Remove attachment" });
                    const removeDisabled = (isPreparingItem || isUploadingItem)
                        ? !state.canCancelUpload
                        : state.isSending;
                    const showReadyCheck = (attachment.status === "uploaded" && !isSendingItem)
                        || isPreparedImageReady(attachment);
                    const statusContent = (
                        <span
                            className={`inline-flex min-w-0 items-center gap-1 text-xs leading-4 tabular-nums ${statusClassName}`}
                            aria-label={attachment.status === "error" && attachment.error ? attachment.error : undefined}
                        >
                            {isBusyItem && <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden="true" />}
                            {showReadyCheck && <Check className="h-3 w-3 shrink-0" aria-hidden="true" />}
                            {attachment.status === "error" && <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />}
                            <span className="truncate">{statusText}</span>
                        </span>
                    );
                    const cardBorder = showProgressBar ? "border-primary/40" : "border-border";
                    const cardWidth = hasImageDetails ? "min-h-22 w-80 max-w-full" : "min-h-16 w-60 max-w-full";
                    return (
                        <div
                            key={attachment.id}
                            className={`relative flex shrink-0 overflow-hidden rounded-lg border bg-background/70 transition-colors ${cardBorder} ${cardWidth}`}
                        >
                            <div className={`relative flex shrink-0 items-center justify-center self-stretch bg-muted ${hasImageDetails ? "w-20" : "w-16"}`}>
                                {isImage && attachment.previewUrl ? (
                                    <img
                                        src={attachment.previewUrl}
                                        alt=""
                                        className="absolute inset-0 h-full w-full object-cover"
                                        draggable={false}
                                        onError={() => actions.onClearPreview(attachment.id)}
                                    />
                                ) : (
                                    <FallbackIcon className="h-6 w-6 text-muted-foreground" aria-hidden="true" />
                                )}
                                {showProgressBar && (
                                    <div
                                        aria-hidden="true"
                                        className="absolute inset-0 flex items-center justify-center bg-background/45 backdrop-blur-[1px]"
                                    >
                                        <Loader2 className="h-4 w-4 animate-spin text-primary" />
                                    </div>
                                )}
                            </div>
                            <div className={`flex min-w-0 flex-1 flex-col justify-center gap-0.5 pl-3 pr-9 ${hasImageDetails ? "py-2.5" : "py-2"}`}>
                                <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium leading-4 text-foreground">
                                    {isImage && <ImageIcon className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />}
                                    {!isImage && isAudio && <AudioLines className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />}
                                    <span className="truncate">{displayName}</span>
                                </div>
                                <span className="truncate text-xs leading-4 tabular-nums text-muted-foreground">
                                    {attachmentSizeText(attachment)}
                                </span>
                                {attachment.status === "error" && attachment.error ? (
                                    <Tooltip>
                                        <TooltipTrigger asChild>
                                            {statusContent}
                                        </TooltipTrigger>
                                        <TooltipContent side="top" align="start" className="max-w-64 whitespace-normal text-left leading-snug">
                                            {attachment.error}
                                        </TooltipContent>
                                    </Tooltip>
                                ) : statusContent}
                                <ComposerAttachmentMetadata attachment={attachment} />
                                {(canRetryUpload || canSendAnyway) && (
                                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5">
                                        {canRetryUpload && (
                                            <SimpleTooltip content={retryTooltip}>
                                                <Button
                                                    type="button"
                                                    variant="link"
                                                    size="inline"
                                                    disabled={state.isSending}
                                                    className="w-fit text-xs font-medium leading-4 text-foreground"
                                                    onClick={() => actions.onRetryUpload(attachment.id)}
                                                    aria-label={t("timeline.composer.attachments.retryNamed", {
                                                        defaultValue: "Retry {{name}}",
                                                        name: displayName,
                                                    })}
                                                >
                                                    {t("common.retry", { defaultValue: "Retry" })}
                                                </Button>
                                            </SimpleTooltip>
                                        )}
                                        {canSendAnyway && (
                                            <Button
                                                type="button"
                                                variant="link"
                                                size="inline"
                                                disabled={state.isSending}
                                                className="w-fit max-w-full justify-start text-xs font-medium leading-4 text-destructive"
                                                aria-label={t("timeline.composer.attachments.sendAnywayNamed", {
                                                    defaultValue: "Send {{name}} anyway without removing metadata",
                                                    name: displayName,
                                                })}
                                                onClick={() => actions.onUploadWithoutMetadataStripping?.(attachment.id)}
                                            >
                                                {t("uploads.images.sendAnyway", { defaultValue: "Send anyway" })}
                                            </Button>
                                        )}
                                    </div>
                                )}
                            </div>
                            <SimpleTooltip content={removeTooltip}>
                                <ComposerAttachmentActionButton
                                    disabled={removeDisabled}
                                    onClick={() => actions.onRemove(attachment.id)}
                                    aria-label={t("timeline.composer.attachments.removeNamed", {
                                        defaultValue: "Remove {{name}}",
                                        name: displayName,
                                    })}
                                >
                                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                                </ComposerAttachmentActionButton>
                            </SimpleTooltip>
                            {showProgressBar && (
                                <div
                                    role="progressbar"
                                    aria-label={isPreparingItem
                                        ? t("timeline.composer.attachments.prepareProgressNamed", {
                                            name: displayName,
                                            defaultValue: "Preparing {{name}}",
                                        })
                                        : t("timeline.composer.attachments.uploadProgressNamed", {
                                            name: displayName,
                                            defaultValue: "Upload progress for {{name}}",
                                        })}
                                    aria-valuemin={0}
                                    aria-valuemax={100}
                                    aria-valuenow={percent ?? undefined}
                                    className="pointer-events-none absolute inset-x-0 bottom-0 h-1 overflow-hidden bg-muted/80"
                                >
                                    {percent !== null ? (
                                        <div
                                            className="relative h-full overflow-hidden bg-primary transition-[width] duration-150 ease-out"
                                            style={{ width: `${percent}%` }}
                                        >
                                            {isUploadingItem && (
                                                <span
                                                    aria-hidden="true"
                                                    className="composer-upload-sheen absolute inset-y-0 left-0 w-1/2 bg-gradient-to-r from-transparent via-primary-foreground/35 to-transparent"
                                                />
                                            )}
                                        </div>
                                    ) : (
                                        <div className="composer-upload-indeterminate h-full w-1/3 rounded-full bg-primary/90" />
                                    )}
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>
        </div>
        </TooltipProvider>
    );
}
