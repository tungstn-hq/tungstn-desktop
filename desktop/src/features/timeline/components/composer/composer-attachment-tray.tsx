import type { TFunction } from "i18next";
import { AlertCircle, AudioLines, Check, FileText, ImageIcon, Loader2, Paperclip, RotateCcw, X } from "lucide-react";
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
    isUploading: boolean;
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
            className={`absolute top-1.5 bg-background/80 text-muted-foreground shadow-sm disabled:cursor-wait ${className ?? ""}`}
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

function attachmentTrayStatus(
    state: ComposerAttachmentTrayState,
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
    if (state.isSending) return t("timeline.composer.actions.sending", { defaultValue: "Sending" });
    if (state.attachments.some((attachment) => attachment.errorCode === "send_failed")) {
        return t("timeline.thread.fileNotSent", { defaultValue: "File not sent" });
    }
    if (failedCount > 0) return t("timeline.composer.attachments.failed", { defaultValue: "Upload failed" });
    if (state.attachments.some((attachment) => attachment.status === "uploaded")) {
        return t("timeline.composer.attachments.review", { defaultValue: "Review before sending" });
    }
    return t("timeline.composer.attachments.readyToSend", { defaultValue: "Ready to send" });
}

function attachmentStatusText(
    attachment: PendingAttachment,
    state: ComposerAttachmentTrayState,
    t: TFunction,
): string {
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

function attachmentStatusClassName(attachment: PendingAttachment, isSending: boolean): string {
    if (attachment.status === "error") return "text-destructive";
    if (attachment.status === "uploading") return "text-primary";
    if (attachment.status === "uploaded" && !isSending && attachment.progress?.phase !== "sending") {
        return "text-emerald-600 dark:text-emerald-400";
    }
    return "text-muted-foreground";
}

function attachmentSizeText(attachment: PendingAttachment): string {
    const progress = attachment.progress;
    if (
        attachment.status === "uploading"
        && progress
        && progress.totalBytes > 0
        && (progress.phase === "staging" || progress.phase === "encrypting" || progress.phase === "uploading")
    ) {
        return `${formatAttachmentSize(progress.bytesSent)} / ${formatAttachmentSize(progress.totalBytes)}`;
    }
    return formatAttachmentSize(attachment.file.size);
}

function attachmentHeaderIcon(uploadingCount: number, isSending: boolean, failedCount: number) {
    if (uploadingCount > 0 || isSending) {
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

    const uploadingCount = state.attachments.filter((attachment) => attachment.status === "uploading").length;
    const failedCount = state.attachments.filter((attachment) => attachment.status === "error").length;
    const headerIcon = attachmentHeaderIcon(uploadingCount, state.isSending, failedCount);
    const headerStatus = attachmentTrayStatus(state, uploadingCount, failedCount, t);

    return (
        <TooltipProvider>
        <div className="mb-2 rounded-xl border border-border bg-card/95 p-2 shadow-sm">
            <div className="mb-2 flex items-center justify-between gap-2 px-1">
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
            <div className="flex gap-2 overflow-x-auto pb-1">
                {state.attachments.map((attachment) => {
                    const displayName = attachment.file.name.trim() || "attachment";
                    const isImage = Boolean(attachment.previewUrl);
                    const hasImageDetails = isImage || Boolean(attachment.uploaded?.metadata_removal)
                        || attachment.uploaded?.mime_type === "image/gif"
                        || Boolean(attachment.canSendWithoutMetadata)
                        || Boolean(attachment.metadataStrippingSkipped);
                    const isAudio = isAudioAttachment(attachment.file);
                    const FallbackIcon = isAudio ? AudioLines : FileText;
                    const isUploadingItem = attachment.status === "uploading";
                    const isSendingItem = attachment.progress?.phase === "sending"
                        || (attachment.status === "uploaded" && state.isSending);
                    const showProgressBar = isUploadingItem || isSendingItem;
                    const percent = isSendingItem ? 100 : attachmentUploadPercent(attachment.progress);
                    const statusText = attachmentStatusText(attachment, state, t);
                    const canRetryUpload = attachment.status === "error" && attachment.errorCode !== "too_large"
                        && attachment.errorCode !== "unsupported" && state.canRetry !== false;
                    const statusClassName = attachmentStatusClassName(attachment, state.isSending);
                    const removeTooltip = isUploadingItem && state.canCancelUpload
                        ? t("timeline.composer.attachments.cancelUpload", { defaultValue: "Cancel upload" })
                        : t("timeline.composer.attachments.remove", { defaultValue: "Remove attachment" });
                    const removeDisabled = isUploadingItem ? !state.canCancelUpload : state.isSending;
                    const statusContent = (
                        <span
                            className={`mt-0.5 inline-flex min-w-0 items-center gap-1 text-xs tabular-nums ${statusClassName}`}
                            aria-label={attachment.status === "error" && attachment.error ? attachment.error : undefined}
                        >
                            {(isUploadingItem || isSendingItem) && <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden="true" />}
                            {attachment.status === "uploaded" && !isSendingItem && <Check className="h-3 w-3 shrink-0" aria-hidden="true" />}
                            {attachment.status === "error" && <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />}
                            <span className="truncate">{statusText}</span>
                        </span>
                    );
                    const cardBorder = showProgressBar ? "border-primary/40" : "border-border";
                    const cardWidth = hasImageDetails ? "min-h-24 w-80 max-w-full" : "w-56 max-w-full";
                    return (
                        <div
                            key={attachment.id}
                            className={`relative flex shrink-0 overflow-hidden rounded-lg border bg-background/70 transition-colors ${cardBorder} ${cardWidth}`}
                        >
                            <div className={`relative flex shrink-0 items-center justify-center bg-muted ${hasImageDetails ? "w-20 self-stretch" : "h-16 w-16"}`}>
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
                            <div className={`flex min-w-0 flex-1 flex-col justify-center px-2 pr-8 ${hasImageDetails ? "py-2" : "py-1.5"}`}>
                                <div className="flex min-w-0 items-center gap-1 text-xs font-medium text-foreground">
                                    {isImage && <ImageIcon className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />}
                                    {!isImage && isAudio && <AudioLines className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />}
                                    <span className="truncate">{displayName}</span>
                                </div>
                                <span className="mt-0.5 truncate text-xs tabular-nums text-muted-foreground">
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
                                {attachment.status === "error" && attachment.canSendWithoutMetadata && actions.onUploadWithoutMetadataStripping && (
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        size="inline"
                                        disabled={state.isSending}
                                        className="mt-1 w-fit max-w-full justify-start text-xs font-medium text-destructive hover:text-destructive"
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
                            {canRetryUpload && (
                                <SimpleTooltip content={attachment.errorCode === "send_failed" ? t("timeline.thread.retryFile", { defaultValue: "Retry sending file" }) : t("timeline.composer.attachments.retry", { defaultValue: "Retry upload" })}>
                                    <ComposerAttachmentActionButton
                                        className="right-8"
                                        disabled={state.isSending}
                                        onClick={() => actions.onRetryUpload(attachment.id)}
                                        aria-label={t("timeline.composer.attachments.retryNamed", {
                                            defaultValue: "Retry {{name}}",
                                            name: displayName,
                                        })}
                                    >
                                        <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                                    </ComposerAttachmentActionButton>
                                </SimpleTooltip>
                            )}
                            <SimpleTooltip content={removeTooltip}>
                                <ComposerAttachmentActionButton
                                    className="right-1.5"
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
                                    aria-label={t("timeline.composer.attachments.uploadProgressNamed", {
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
