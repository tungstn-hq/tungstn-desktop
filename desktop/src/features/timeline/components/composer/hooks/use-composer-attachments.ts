import { useCallback, useEffect, useRef, useState, type ChangeEvent, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { discardUploadGrant } from "@/core/platform/upload-files";
import {
    canPreviewImage,
    revokePendingAttachment,
    type AttachmentUploadProgressState,
    type PendingAttachment,
} from "../composer-attachments";
import {
    attachmentErrorSummary,
    failedUploadAttachmentError,
    oversizedAttachmentError,
} from "../composer-attachment-errors";
import { resolveMediaUploadConfig } from "../../../state/media-upload-config-cache";
import type { ComposerEditorHandle } from "../composer-editor-handle";
import type { MediaUploadConfig, RoomUploadedAttachment } from "@/generated/bindings";

interface UseComposerAttachmentsArgs {
    clientId: string;
    roomId: string;
    editorRef: RefObject<ComposerEditorHandle | null>;
    closePickers: () => void;
    getMediaUploadConfig: () => Promise<MediaUploadConfig>;
    uploadAttachment: (
        file: File,
        signal?: AbortSignal,
        options?: {
            skipMetadataStripping?: boolean;
            onProgress?: (progress: AttachmentUploadProgressState) => void;
        },
    ) => Promise<RoomUploadedAttachment>;
    sendUploadedAttachment: (
        attachment: RoomUploadedAttachment,
        options: SendPendingAttachmentOptions,
    ) => Promise<string>;
    onClearReply: () => void;
    onScrollToBottom: () => void;
}

export interface SendPendingAttachmentOptions {
    replyToEventId: string | null;
    caption?: string | null;
    formattedCaption?: string | null;
    mentionedUserIds?: string[];
    beforeSendAttachments?: () => Promise<void>;
}

interface UseComposerAttachmentsResult {
    pendingAttachments: PendingAttachment[];
    getPendingAttachments: () => PendingAttachment[];
    arePendingAttachmentsReady: boolean;
    hasAttachmentUploadFailures: boolean;
    hasBlockingAttachmentFailures: boolean;
    hasMetadataBypassableFailures: boolean;
    isSendingAttachment: boolean;
    isUploadingAttachment: boolean;
    attachmentError: string | null;
    addPendingAttachmentFiles: (files: File[]) => void;
    removePendingAttachment: (id: string) => void;
    retryPendingAttachmentUpload: (id: string) => Promise<boolean>;
    sendPendingAttachmentWithoutMetadata: (id: string) => Promise<boolean>;
    sendMetadataFailedAttachmentsAnyway: () => Promise<boolean>;
    clearPendingAttachmentPreview: (id: string) => void;
    sendPendingAttachments: (
        attachments: PendingAttachment[],
        options: SendPendingAttachmentOptions,
    ) => Promise<boolean>;
    handleAttachmentInputChange: (event: ChangeEvent<HTMLInputElement>) => void;
}

function isBlockingAttachmentError(attachment: PendingAttachment): boolean {
    if (attachment.status !== "error") return false;
    return attachment.errorCode === "too_large"
        || attachment.errorCode === "unsupported"
        || Boolean(attachment.canSendWithoutMetadata);
}

export function useComposerAttachments({
    clientId,
    roomId,
    editorRef,
    closePickers,
    getMediaUploadConfig,
    uploadAttachment,
    sendUploadedAttachment,
    onClearReply,
    onScrollToBottom,
}: UseComposerAttachmentsArgs): UseComposerAttachmentsResult {
    const { t } = useTranslation();
    const [isSendingAttachment, setIsSendingAttachment] = useState(false);
    const [attachmentError, setAttachmentError] = useState<string | null>(null);
    const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
    const attachmentIdRef = useRef(0);
    const pendingAttachmentsRef = useRef<PendingAttachment[]>([]);
    const uploadGenerationRef = useRef(0);
    const uploadControllersRef = useRef(new Map<string, AbortController>());
    const inFlightRetryIdsRef = useRef(new Set<string>());
    const removedAttachmentIdsRef = useRef(new Set<string>());
    const sendingBatchRef = useRef(false);

    const focusEditorSoon = useCallback(() => {
        requestAnimationFrame(() => {
            editorRef.current?.focus();
        });
    }, [editorRef]);

    const updatePendingAttachments = useCallback(
        (
            updater: (current: PendingAttachment[]) => PendingAttachment[],
            options?: { syncErrorSummary?: boolean },
        ) => {
            const next = updater(pendingAttachmentsRef.current);
            pendingAttachmentsRef.current = next;
            setPendingAttachments(next);
            if (options?.syncErrorSummary) {
                setAttachmentError(attachmentErrorSummary(next, t));
            }
            return next;
        },
        [t],
    );

    const getPendingAttachments = useCallback(() => pendingAttachmentsRef.current, []);

    useEffect(() => () => {
        uploadGenerationRef.current += 1;
        uploadControllersRef.current.forEach((controller) => controller.abort());
        uploadControllersRef.current.clear();
        inFlightRetryIdsRef.current.clear();
        sendingBatchRef.current = false;
        pendingAttachmentsRef.current.forEach((attachment) => {
            revokePendingAttachment(attachment);
            discardUploadGrant(attachment.file);
        });
        pendingAttachmentsRef.current = [];
    }, []);

    useEffect(() => {
        uploadGenerationRef.current += 1;
        uploadControllersRef.current.forEach((controller) => controller.abort());
        uploadControllersRef.current.clear();
        inFlightRetryIdsRef.current.clear();
        removedAttachmentIdsRef.current.clear();
        sendingBatchRef.current = false;
        const previous = pendingAttachmentsRef.current;
        previous.forEach((attachment) => {
            revokePendingAttachment(attachment);
            discardUploadGrant(attachment.file);
        });
        pendingAttachmentsRef.current = [];
        setPendingAttachments([]);
        setAttachmentError(null);
    }, [clientId, roomId]);

    const uploadPendingAttachment = useCallback(async (
        attachment: PendingAttachment,
        generation: number,
        options?: { skipMetadataStripping?: boolean },
    ): Promise<RoomUploadedAttachment | null> => {
        if (uploadGenerationRef.current !== generation || removedAttachmentIdsRef.current.has(attachment.id)) {
            return null;
        }
        const controller = new AbortController();
        uploadControllersRef.current.set(attachment.id, controller);
        const skipMetadataStripping = options?.skipMetadataStripping === true;
        updatePendingAttachments(
            (current) => current.map((item) => (
                item.id === attachment.id
                    ? {
                        ...item,
                        canSendWithoutMetadata: false,
                        error: null,
                        errorCode: null,
                        errorLabel: null,
                        metadataStrippingSkipped: false,
                        progress: null,
                        status: "uploading" as const,
                        uploaded: null,
                    }
                    : item
            )),
            { syncErrorSummary: true },
        );
        const handleProgress = (progress: AttachmentUploadProgressState) => {
            if (
                controller.signal.aborted
                || uploadGenerationRef.current !== generation
                || removedAttachmentIdsRef.current.has(attachment.id)
            ) {
                return;
            }
            updatePendingAttachments((current) => current.map((item) => (
                item.id === attachment.id && item.status === "uploading"
                    ? { ...item, progress }
                    : item
            )));
        };
        try {
            const uploaded = await uploadAttachment(attachment.file, controller.signal, {
                ...(skipMetadataStripping ? { skipMetadataStripping: true } : {}),
                onProgress: handleProgress,
            });
            if (
                controller.signal.aborted
                || uploadGenerationRef.current !== generation
                || removedAttachmentIdsRef.current.has(attachment.id)
            ) {
                return null;
            }
            updatePendingAttachments(
                (current) => current.map((item) => (
                    item.id === attachment.id
                        ? {
                            ...item,
                            canSendWithoutMetadata: false,
                            error: null,
                            errorCode: null,
                            errorLabel: null,
                            metadataStrippingSkipped: skipMetadataStripping,
                            progress: null,
                            status: "uploaded" as const,
                            uploaded,
                        }
                        : item
                )),
                { syncErrorSummary: true },
            );
            return uploaded;
        } catch (error) {
            if (
                controller.signal.aborted
                || uploadGenerationRef.current !== generation
                || removedAttachmentIdsRef.current.has(attachment.id)
            ) {
                return null;
            }
            console.error("Failed to upload attachment", error);
            const details = failedUploadAttachmentError(error, t);
            if (details.code === "too_large") {
                discardUploadGrant(attachment.file);
            }
            updatePendingAttachments(
                (current) => current.map((item) => (
                    item.id === attachment.id
                        ? {
                            ...item,
                            canSendWithoutMetadata: !skipMetadataStripping && Boolean(details.canSendWithoutMetadata),
                            error: details.message,
                            errorCode: details.code,
                            errorLabel: details.label,
                            metadataStrippingSkipped: false,
                            progress: null,
                            status: "error" as const,
                            uploaded: null,
                        }
                        : item
                )),
                { syncErrorSummary: true },
            );
            return null;
        } finally {
            if (uploadControllersRef.current.get(attachment.id) === controller) {
                uploadControllersRef.current.delete(attachment.id);
            }
        }
    }, [t, updatePendingAttachments, uploadAttachment]);

    const loadMediaUploadConfig = useCallback(
        () => resolveMediaUploadConfig(clientId, getMediaUploadConfig),
        [clientId, getMediaUploadConfig],
    );

    const addPendingAttachmentFiles = useCallback((files: File[]) => {
        if (files.length === 0) return;

        setAttachmentError(null);
        closePickers();
        const generation = uploadGenerationRef.current;

        void (async () => {
            const uploadConfig = await loadMediaUploadConfig();
            if (uploadGenerationRef.current !== generation) {
                files.forEach(discardUploadGrant);
                return;
            }

            const nextAttachments = files.map((file) => {
                attachmentIdRef.current += 1;
                const errorDetails = uploadConfig ? oversizedAttachmentError(file, uploadConfig, t) : null;
                if (errorDetails) {
                    discardUploadGrant(file);
                }
                return {
                    error: errorDetails?.message ?? null,
                    errorCode: errorDetails?.code ?? null,
                    errorLabel: errorDetails?.label ?? null,
                    file,
                    id: `attachment-${Date.now()}-${attachmentIdRef.current}`,
                    previewUrl: canPreviewImage(file) ? URL.createObjectURL(file) : null,
                    progress: null,
                    status: errorDetails ? "error" as const : "selected" as const,
                    uploaded: null,
                };
            });
            updatePendingAttachments(
                (current) => [...current, ...nextAttachments],
                { syncErrorSummary: true },
            );
            focusEditorSoon();
        })();
    }, [closePickers, focusEditorSoon, loadMediaUploadConfig, t, updatePendingAttachments]);

    const removePendingAttachment = useCallback((id: string) => {
        if (isSendingAttachment) return;
        removedAttachmentIdsRef.current.add(id);
        inFlightRetryIdsRef.current.delete(id);
        uploadControllersRef.current.get(id)?.abort();
        const existing = pendingAttachmentsRef.current.find((item) => item.id === id);
        if (existing) {
            revokePendingAttachment(existing);
            discardUploadGrant(existing.file);
        }
        updatePendingAttachments(
            (current) => current.filter((item) => item.id !== id),
            { syncErrorSummary: true },
        );
        focusEditorSoon();
    }, [focusEditorSoon, isSendingAttachment, updatePendingAttachments]);

    const startPendingAttachmentRetry = useCallback(async (
        id: string,
        options?: { skipMetadataStripping?: boolean },
    ): Promise<boolean> => {
        if (isSendingAttachment) return false;
        if (inFlightRetryIdsRef.current.has(id) || uploadControllersRef.current.has(id)) return false;
        const attachment = pendingAttachmentsRef.current.find((item) => item.id === id);
        if (!attachment || attachment.status === "uploading") return false;

        inFlightRetryIdsRef.current.add(id);
        const generation = uploadGenerationRef.current;
        try {
            const uploadConfig = await loadMediaUploadConfig();
            if (uploadGenerationRef.current !== generation || removedAttachmentIdsRef.current.has(id)) {
                return false;
            }

            const tooLargeError = uploadConfig ? oversizedAttachmentError(attachment.file, uploadConfig, t) : null;
            if (tooLargeError) {
                discardUploadGrant(attachment.file);
                updatePendingAttachments(
                    (current) => current.map((item) => (
                        item.id === id
                            ? {
                                ...item,
                                canSendWithoutMetadata: false,
                                error: tooLargeError.message,
                                errorCode: tooLargeError.code,
                                errorLabel: tooLargeError.label,
                                metadataStrippingSkipped: false,
                                progress: null,
                                status: "error" as const,
                                uploaded: null,
                            }
                            : item
                    )),
                    { syncErrorSummary: true },
                );
                return false;
            }

            const uploaded = await uploadPendingAttachment(attachment, generation, options);
            return uploaded !== null;
        } finally {
            inFlightRetryIdsRef.current.delete(id);
        }
    }, [isSendingAttachment, loadMediaUploadConfig, t, updatePendingAttachments, uploadPendingAttachment]);

    const retryPendingAttachmentUpload = useCallback(
        (id: string) => startPendingAttachmentRetry(id),
        [startPendingAttachmentRetry],
    );

    const sendPendingAttachmentWithoutMetadata = useCallback(
        (id: string) => startPendingAttachmentRetry(id, { skipMetadataStripping: true }),
        [startPendingAttachmentRetry],
    );

    const sendMetadataFailedAttachmentsAnyway = useCallback(async () => {
        if (isSendingAttachment) return false;
        const targets = pendingAttachmentsRef.current.filter(
            (attachment) => attachment.status === "error" && attachment.canSendWithoutMetadata,
        );
        if (targets.length === 0) return false;
        const results = await Promise.all(
            targets.map((attachment) =>
                startPendingAttachmentRetry(attachment.id, { skipMetadataStripping: true }),
            ),
        );
        return results.every(Boolean);
    }, [isSendingAttachment, startPendingAttachmentRetry]);

    const clearPendingAttachmentPreview = useCallback((id: string) => {
        updatePendingAttachments((current) => current.map((attachment) => {
            if (attachment.id !== id || !attachment.previewUrl) return attachment;
            URL.revokeObjectURL(attachment.previewUrl);
            return { ...attachment, previewUrl: null };
        }));
    }, [updatePendingAttachments]);

    const sendPendingAttachments = useCallback(async (
        attachments: PendingAttachment[],
        options: SendPendingAttachmentOptions,
    ) => {
        if (attachments.length === 0 || isSendingAttachment || sendingBatchRef.current) return false;
        if (attachments.some(isBlockingAttachmentError)) return false;

        sendingBatchRef.current = true;
        const generation = uploadGenerationRef.current;
        try {
            const needsUpload = attachments.filter(
                (attachment) => attachment.status !== "uploaded" || !attachment.uploaded,
            );
            if (needsUpload.length > 0) {
                const uploadConfig = await loadMediaUploadConfig();
                if (uploadGenerationRef.current !== generation) return false;

                let hasOversized = false;
                const oversizedById = new Map<string, ReturnType<typeof oversizedAttachmentError>>();
                for (const attachment of needsUpload) {
                    const tooLargeError = uploadConfig
                        ? oversizedAttachmentError(attachment.file, uploadConfig, t)
                        : null;
                    if (tooLargeError) {
                        hasOversized = true;
                        discardUploadGrant(attachment.file);
                        oversizedById.set(attachment.id, tooLargeError);
                    }
                }
                if (hasOversized) {
                    updatePendingAttachments(
                        (current) => current.map((item) => {
                            const issue = oversizedById.get(item.id);
                            if (!issue) return item;
                            return {
                                ...item,
                                canSendWithoutMetadata: false,
                                error: issue.message,
                                errorCode: issue.code,
                                errorLabel: issue.label,
                                metadataStrippingSkipped: false,
                                progress: null,
                                status: "error" as const,
                                uploaded: null,
                            };
                        }),
                        { syncErrorSummary: true },
                    );
                    return false;
                }

                await Promise.all(
                    needsUpload.map((attachment) => uploadPendingAttachment(attachment, generation)),
                );
                if (uploadGenerationRef.current !== generation) return false;
            }

            const targetIds = new Set(attachments.map((item) => item.id));
            const remaining = pendingAttachmentsRef.current.filter(
                (item) => targetIds.has(item.id) && !removedAttachmentIdsRef.current.has(item.id),
            );
            if (remaining.length === 0) {
                // Every attachment in this send batch was cancelled/removed mid-upload.
                return false;
            }
            if (remaining.some((item) => item.status !== "uploaded" || !item.uploaded)) {
                return false;
            }

            setIsSendingAttachment(true);
            setAttachmentError(null);
            onScrollToBottom();
            const remainingIds = new Set(remaining.map((item) => item.id));
            updatePendingAttachments((current) => current.map((item) => (
                remainingIds.has(item.id)
                    ? {
                        ...item,
                        progress: {
                            phase: "sending",
                            bytesSent: item.file.size,
                            totalBytes: item.file.size,
                        },
                    }
                    : item
            )));

            try {
                if (options.beforeSendAttachments) {
                    await options.beforeSendAttachments();
                }
                const attachmentOptions = attachments.length === 1
                    ? {
                        replyToEventId: options.replyToEventId,
                        caption: options.caption,
                        formattedCaption: options.formattedCaption,
                        mentionedUserIds: options.mentionedUserIds,
                    }
                    : { replyToEventId: options.replyToEventId };
                for (const attachment of remaining) {
                    if (!attachment.uploaded) {
                        throw new Error("Attachment has not uploaded");
                    }
                    const eventId = await sendUploadedAttachment(attachment.uploaded, attachmentOptions);
                    if (eventId) onScrollToBottom();
                    const sent = pendingAttachmentsRef.current.find((item) => item.id === attachment.id);
                    if (sent) revokePendingAttachment(sent);
                    updatePendingAttachments((current) => current.filter((item) => item.id !== attachment.id));
                }
                onClearReply();
                return true;
            } catch (error) {
                console.error("Failed to send attachment", error);
                updatePendingAttachments((current) => current.map((item) => (
                    remainingIds.has(item.id)
                        ? { ...item, progress: null }
                        : item
                )));
                setAttachmentError(t("timeline.composer.attachments.errors.sendFailed", { defaultValue: "Failed to send attachment." }));
                return false;
            } finally {
                setIsSendingAttachment(false);
                focusEditorSoon();
            }
        } finally {
            sendingBatchRef.current = false;
        }
    }, [
        focusEditorSoon,
        isSendingAttachment,
        loadMediaUploadConfig,
        onClearReply,
        onScrollToBottom,
        sendUploadedAttachment,
        t,
        updatePendingAttachments,
        uploadPendingAttachment,
    ]);

    const handleAttachmentInputChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        const input = event.currentTarget;
        const files = Array.from(input.files ?? []);
        input.value = "";
        addPendingAttachmentFiles(files);
    }, [addPendingAttachmentFiles]);

    const isUploadingAttachment = isSendingAttachment
        || pendingAttachments.some((attachment) => attachment.status === "uploading");
    const arePendingAttachmentsReady = pendingAttachments.length > 0
        && pendingAttachments.every((attachment) => !isBlockingAttachmentError(attachment) && attachment.status !== "uploading");
    const hasAttachmentUploadFailures = pendingAttachments.some((attachment) => attachment.status === "error");
    const hasBlockingAttachmentFailures = pendingAttachments.some(isBlockingAttachmentError);
    const hasMetadataBypassableFailures = pendingAttachments.some(
        (attachment) => attachment.status === "error" && attachment.canSendWithoutMetadata,
    );

    return {
        pendingAttachments,
        getPendingAttachments,
        arePendingAttachmentsReady,
        hasAttachmentUploadFailures,
        hasBlockingAttachmentFailures,
        hasMetadataBypassableFailures,
        isSendingAttachment,
        isUploadingAttachment,
        attachmentError,
        addPendingAttachmentFiles,
        removePendingAttachment,
        retryPendingAttachmentUpload,
        sendPendingAttachmentWithoutMetadata,
        sendMetadataFailedAttachmentsAnyway,
        clearPendingAttachmentPreview,
        sendPendingAttachments,
        handleAttachmentInputChange,
    };
}
