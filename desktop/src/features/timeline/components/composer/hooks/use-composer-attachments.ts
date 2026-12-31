import { useCallback, useEffect, useRef, useState, type ChangeEvent, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { discardUploadGrant } from "@/core/platform/upload-files";
import {
    canPreviewImage,
    revokePendingAttachment,
    shouldPrepareAttachmentLocally,
    type AttachmentUploadProgressState,
    type PendingAttachment,
} from "../composer-attachments";
import type { PreparedAttachmentPreview } from "@/core/bridge/rooms";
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
    prepareAttachment?: (
        file: File,
        signal?: AbortSignal,
        options?: {
            onProgress?: (progress: AttachmentUploadProgressState) => void;
        },
    ) => Promise<PreparedAttachmentPreview | null>;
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

const MAX_CONCURRENT_PREPARATIONS = 2;

const CLEAR_ERROR_FIELDS = {
    canSendWithoutMetadata: false,
    error: null,
    errorCode: null,
    errorLabel: null,
    errorStage: null,
} as const;

interface QueuedPreparation {
    attachment: PendingAttachment;
    generation: number;
    resolve: (prepared: boolean) => void;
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
    prepareAttachment,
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
    const sendingBatchIdsRef = useRef(new Set<string>());
    const activePrepareCountRef = useRef(0);
    const prepareQueueRef = useRef<QueuedPreparation[]>([]);
    const drainPrepareQueueRef = useRef<() => void>(() => {});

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

    const clearPrepareQueue = useCallback(() => {
        const queued = prepareQueueRef.current;
        prepareQueueRef.current = [];
        queued.forEach((entry) => entry.resolve(false));
    }, []);

    useEffect(() => () => {
        uploadGenerationRef.current += 1;
        clearPrepareQueue();
        uploadControllersRef.current.forEach((controller) => controller.abort());
        uploadControllersRef.current.clear();
        inFlightRetryIdsRef.current.clear();
        sendingBatchIdsRef.current.clear();
        pendingAttachmentsRef.current.forEach((attachment) => {
            revokePendingAttachment(attachment);
            discardUploadGrant(attachment.file);
        });
        pendingAttachmentsRef.current = [];
    }, [clearPrepareQueue]);

    useEffect(() => {
        uploadGenerationRef.current += 1;
        clearPrepareQueue();
        uploadControllersRef.current.forEach((controller) => controller.abort());
        uploadControllersRef.current.clear();
        inFlightRetryIdsRef.current.clear();
        removedAttachmentIdsRef.current.clear();
        sendingBatchIdsRef.current.clear();
        const previous = pendingAttachmentsRef.current;
        previous.forEach((attachment) => {
            revokePendingAttachment(attachment);
            discardUploadGrant(attachment.file);
        });
        pendingAttachmentsRef.current = [];
        setPendingAttachments([]);
        setAttachmentError(null);
    }, [clearPrepareQueue, clientId, roomId]);

    const runPreparedAttachment = useCallback(async (
        attachment: PendingAttachment,
        generation: number,
    ): Promise<boolean> => {
        if (!prepareAttachment) return false;
        if (
            uploadGenerationRef.current !== generation
            || removedAttachmentIdsRef.current.has(attachment.id)
            || sendingBatchIdsRef.current.has(attachment.id)
            || uploadControllersRef.current.has(attachment.id)
        ) {
            return false;
        }
        const live = pendingAttachmentsRef.current.find((item) => item.id === attachment.id);
        if (!live || live.status !== "preparing") {
            return false;
        }
        const controller = new AbortController();
        uploadControllersRef.current.set(attachment.id, controller);
        const handleProgress = (progress: AttachmentUploadProgressState) => {
            if (
                controller.signal.aborted
                || uploadGenerationRef.current !== generation
                || removedAttachmentIdsRef.current.has(attachment.id)
            ) {
                return;
            }
            updatePendingAttachments((current) => current.map((item) => (
                item.id === attachment.id && item.status === "preparing"
                    ? { ...item, progress }
                    : item
            )));
        };
        try {
            const prepared = await prepareAttachment(attachment.file, controller.signal, {
                onProgress: handleProgress,
            });
            if (
                controller.signal.aborted
                || uploadGenerationRef.current !== generation
                || removedAttachmentIdsRef.current.has(attachment.id)
            ) {
                discardUploadGrant(attachment.file);
                return false;
            }
            updatePendingAttachments(
                (current) => current.map((item) => (
                    item.id === attachment.id && item.status === "preparing"
                        ? {
                            ...item,
                            ...CLEAR_ERROR_FIELDS,
                            metadataStrippingSkipped: false,
                            prepared: prepared ?? null,
                            progress: null,
                            status: "selected" as const,
                            uploaded: null,
                        }
                        : item
                )),
                { syncErrorSummary: true },
            );
            return prepared !== null;
        } catch (error) {
            if (
                controller.signal.aborted
                || uploadGenerationRef.current !== generation
                || removedAttachmentIdsRef.current.has(attachment.id)
            ) {
                discardUploadGrant(attachment.file);
                return false;
            }
            console.error("Failed to prepare attachment", error);
            const details = failedUploadAttachmentError(error, t, "prepare");
            updatePendingAttachments(
                (current) => current.map((item) => (
                    item.id === attachment.id && item.status === "preparing"
                        ? {
                            ...item,
                            canSendWithoutMetadata: Boolean(details.canSendWithoutMetadata),
                            error: details.message,
                            errorCode: details.code,
                            errorLabel: details.label,
                            errorStage: "prepare" as const,
                            metadataStrippingSkipped: false,
                            prepared: null,
                            progress: null,
                            status: "error" as const,
                            uploaded: null,
                        }
                        : item
                )),
                { syncErrorSummary: true },
            );
            return false;
        } finally {
            if (uploadControllersRef.current.get(attachment.id) === controller) {
                uploadControllersRef.current.delete(attachment.id);
            }
        }
    }, [prepareAttachment, t, updatePendingAttachments]);

    const drainPrepareQueue = useCallback(() => {
        while (
            activePrepareCountRef.current < MAX_CONCURRENT_PREPARATIONS
            && prepareQueueRef.current.length > 0
        ) {
            const next = prepareQueueRef.current.shift()!;
            activePrepareCountRef.current += 1;
            void runPreparedAttachment(next.attachment, next.generation)
                .then(next.resolve)
                .finally(() => {
                    activePrepareCountRef.current = Math.max(0, activePrepareCountRef.current - 1);
                    drainPrepareQueueRef.current();
                });
        }
    }, [runPreparedAttachment]);

    useEffect(() => {
        drainPrepareQueueRef.current = drainPrepareQueue;
    }, [drainPrepareQueue]);

    const preparePendingAttachment = useCallback(async (
        attachment: PendingAttachment,
        generation: number,
    ): Promise<boolean> => {
        if (!prepareAttachment) return false;
        if (uploadGenerationRef.current !== generation || removedAttachmentIdsRef.current.has(attachment.id)) {
            return false;
        }
        const shouldPrepare = await shouldPrepareAttachmentLocally(attachment.file);
        if (
            !shouldPrepare
            || uploadGenerationRef.current !== generation
            || removedAttachmentIdsRef.current.has(attachment.id)
            || sendingBatchIdsRef.current.has(attachment.id)
            || uploadControllersRef.current.has(attachment.id)
            || prepareQueueRef.current.some((entry) => entry.attachment.id === attachment.id)
        ) {
            return false;
        }
        const live = pendingAttachmentsRef.current.find((item) => item.id === attachment.id);
        if (!live || (live.status !== "selected" && !(live.status === "error" && live.errorStage === "prepare"))) {
            return false;
        }
        updatePendingAttachments(
            (current) => current.map((item) => (
                item.id === attachment.id
                    ? {
                        ...item,
                        ...CLEAR_ERROR_FIELDS,
                        metadataStrippingSkipped: false,
                        prepared: null,
                        progress: { phase: "preparing" as const, bytesSent: 0, totalBytes: item.file.size },
                        status: "preparing" as const,
                        uploaded: null,
                    }
                    : item
            )),
            { syncErrorSummary: true },
        );
        return await new Promise<boolean>((resolve) => {
            prepareQueueRef.current.push({ attachment, generation, resolve });
            drainPrepareQueue();
        });
    }, [drainPrepareQueue, prepareAttachment, updatePendingAttachments]);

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
                    ? { ...item, ...CLEAR_ERROR_FIELDS, metadataStrippingSkipped: false, progress: null, status: "uploading" as const, uploaded: null }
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
                        ? { ...item, ...CLEAR_ERROR_FIELDS, metadataStrippingSkipped: skipMetadataStripping, progress: null, status: "uploaded" as const, uploaded }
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
                            errorStage: "upload" as const,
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
            for (const attachment of nextAttachments) {
                if (attachment.status === "selected") {
                    void preparePendingAttachment(attachment, generation);
                }
            }
        })();
    }, [closePickers, focusEditorSoon, loadMediaUploadConfig, preparePendingAttachment, t, updatePendingAttachments]);

    const removePendingAttachment = useCallback((id: string) => {
        if (isSendingAttachment) return;
        removedAttachmentIdsRef.current.add(id);
        inFlightRetryIdsRef.current.delete(id);
        const remainingQueue: QueuedPreparation[] = [];
        for (const entry of prepareQueueRef.current) {
            if (entry.attachment.id === id) entry.resolve(false);
            else remainingQueue.push(entry);
        }
        prepareQueueRef.current = remainingQueue;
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
        if (!attachment || attachment.status === "uploading" || attachment.status === "preparing") return false;

        if (attachment.errorStage === "prepare") {
            if (options?.skipMetadataStripping) {
                updatePendingAttachments(
                    (current) => current.map((item) => (
                        item.id === id
                            ? { ...item, ...CLEAR_ERROR_FIELDS, metadataStrippingSkipped: true, prepared: null, progress: null, status: "selected" as const, uploaded: null }
                            : item
                    )),
                    { syncErrorSummary: true },
                );
                return false;
            }
            inFlightRetryIdsRef.current.add(id);
            const generation = uploadGenerationRef.current;
            try {
                await preparePendingAttachment(attachment, generation);
                return false;
            } finally {
                inFlightRetryIdsRef.current.delete(id);
            }
        }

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
    }, [isSendingAttachment, loadMediaUploadConfig, preparePendingAttachment, t, updatePendingAttachments, uploadPendingAttachment]);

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
        if (attachments.length === 0 || isSendingAttachment || sendingBatchIdsRef.current.size > 0) return false;
        if (attachments.some(isBlockingAttachmentError)) return false;
        const targetIds = new Set(attachments.map((item) => item.id));
        const liveTargetsBefore = pendingAttachmentsRef.current.filter(
            (item) => targetIds.has(item.id) && !removedAttachmentIdsRef.current.has(item.id),
        );
        if (
            liveTargetsBefore.length === 0
            || liveTargetsBefore.some(
                (item) => isBlockingAttachmentError(item) || item.status === "preparing" || item.status === "uploading",
            )
        ) {
            return false;
        }

        targetIds.forEach((id) => sendingBatchIdsRef.current.add(id));
        const generation = uploadGenerationRef.current;
        try {
            const needsUpload = liveTargetsBefore.filter(
                (attachment) => attachment.status !== "uploaded" || !attachment.uploaded,
            );
            if (needsUpload.length > 0) {
                const uploadConfig = await loadMediaUploadConfig();
                if (uploadGenerationRef.current !== generation) return false;

                const liveNeedsUpload = pendingAttachmentsRef.current.filter(
                    (item) => targetIds.has(item.id)
                        && !removedAttachmentIdsRef.current.has(item.id)
                        && (item.status !== "uploaded" || !item.uploaded),
                );
                if (liveNeedsUpload.some((item) => item.status === "preparing" || item.status === "uploading")) {
                    return false;
                }

                let hasOversized = false;
                const oversizedById = new Map<string, ReturnType<typeof oversizedAttachmentError>>();
                for (const attachment of liveNeedsUpload) {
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
                    liveNeedsUpload.map((attachment) => uploadPendingAttachment(
                        attachment,
                        generation,
                        attachment.metadataStrippingSkipped ? { skipMetadataStripping: true } : undefined,
                    )),
                );
                if (uploadGenerationRef.current !== generation) return false;
            }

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
            targetIds.forEach((id) => sendingBatchIdsRef.current.delete(id));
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
        || pendingAttachments.some(
            (attachment) => attachment.status === "preparing" || attachment.status === "uploading",
        );
    const arePendingAttachmentsReady = pendingAttachments.length > 0
        && pendingAttachments.every((attachment) => (
            !isBlockingAttachmentError(attachment)
            && attachment.status !== "preparing"
            && attachment.status !== "uploading"
        ));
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
