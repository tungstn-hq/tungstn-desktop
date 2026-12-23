import { useComposerInput } from "./hooks/use-composer-input";
import { ComposerAccessNotice, usePostingGuard, type ComposerAccess, type RoomReplacementAction } from "./composer-access";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { ComposerDraftStatus, useComposerDraft } from "./hooks/use-composer-draft";
import { toast } from "sonner";
import type { DraftReply } from "@/core/platform/local-drafts";
import { forwardRef, useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo, useImperativeHandle } from "react";
import * as roomBridge from "@/core/bridge/rooms";
import { useTimelineOpenAction } from "@/features/timeline/state/timeline-store-access";
import type { Permissions, RoomAccessPreview, TimelineEventData } from "@/core/types";
import type { GifSearchResult } from "./gif-picker";
import type { ComposerEditorHandle } from "./composer-editor-handle";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import type { EffectiveEmoticonEntry } from "../emoticons/room-emoticon-utils";
import { useComposerSendFlow } from "./hooks/use-composer-send-flow";
import { useComposerEditShortcut } from "./hooks/use-composer-edit-shortcut";
import { useComposerAttachments } from "./hooks/use-composer-attachments";
import type { AttachmentUploadProgressState } from "./composer-attachments";
import { ComposerAttachmentTray } from "./composer-attachment-tray";
import { ComposerReplyBanner } from "./composer-reply-banner";
import { ComposerInputSurface } from "./composer-input-surface";
import { ImageUploadErrorBanner } from "@/shared/image-upload-error-banner";
import type { SlashCommandParameterRenderMetadataMap } from "./composer-slash-command-input";
import { buildSendSafeCustomEmojiMap } from "../../model/composer-mentions";
import { buildComposerMessagePayload, composerBodyMayContainMention } from "../../model/composer-rich-text/payload-builder";
import { sendComposerUploadedAttachment, uploadComposerAttachment } from "./composer-send-attachment";
import { defaultSlashCommandController, type SlashCommandDraft } from "./composer-slash-commands";
import { resolveUrlCleanupPolicy } from "../../model/url-cleanup/use-url-cleanup-policy";

const JOIN_PREVIEW_DEBOUNCE_MS = 300;

type JoinCommandPreviewState =
    | { status: "idle"; key: null }
    | { status: "loading"; key: string; clientId: string; roomAddress: string }
    | { status: "valid"; key: string; clientId: string; roomAddress: string; preview: RoomAccessPreview }
    | { status: "invalid"; key: string; clientId: string; roomAddress: string; message: string };

function normalizeJoinRoomAddress(value: string): string {
    return value.trim();
}

function getJoinPreviewKey(clientId: string, roomAddress: string): string {
    return JSON.stringify([clientId, roomAddress]);
}

function getJoinCommandRoomAddress(draft: SlashCommandDraft | null): string | null {
    if (draft?.command.id !== "join") return null;

    const parameter = draft.parameters.find((candidate) => candidate.definition.id === "roomAddress");
    if (!parameter || parameter.validation.state !== "valid") return null;

    return normalizeJoinRoomAddress(parameter.value) || null;
}

function getJoinPreviewDisplayName(preview: RoomAccessPreview): string {
    return preview.display_name?.trim() || preview.address || preview.room_id;
}

interface ComposerProps {
    access?: ComposerAccess;
    permissions?: Permissions | null;
    replacementAction?: RoomReplacementAction;
    suspendAutoFocus?: boolean;
    roomId: string;
    clientId: string;
    effectiveEmojiEntries: EffectiveEmoticonEntry[];
    emoticonMap: ReadonlyMap<string, string>;
    customGifResults: GifSearchResult[];
    replyingTo: DraftReply | TimelineEventData | null;
    editingEventId?: string | null;
    lastEditableOwnEvent?: TimelineEventData | null;
    onBeginEditPreviousMessage?: (event: TimelineEventData) => void;
    onFocusActiveEdit?: (eventId: string) => void;
    onClearReply: () => void;
    onMessageSent?: () => void;
    onScrollToBottom: () => void;
}

export interface ComposerHandle {
    addAttachmentFiles: (files: File[]) => void;
}

export const Composer = forwardRef<ComposerHandle, ComposerProps>(function Composer({
    access = "writable", permissions = null, replacementAction,
    suspendAutoFocus = false,
    roomId,
    clientId,
    effectiveEmojiEntries,
    emoticonMap,
    customGifResults,
    replyingTo,
    editingEventId = null,
    lastEditableOwnEvent = null,
    onBeginEditPreviousMessage,
    onFocusActiveEdit,
    onClearReply,
    onMessageSent,
    onScrollToBottom,
}: ComposerProps, ref) {
    const { t } = useTranslation();
    const writable = access === "writable";
    const posting = usePostingGuard(clientId, roomId, writable);
    const { text, cursorPosition, setText, onMessageAccepted, onReplyAccepted } = useComposerDraft(clientId, roomId, onClearReply);
    const openTimeline = useTimelineOpenAction();
    const editorRef = useRef<ComposerEditorHandle>(null);
    const attachmentInputRef = useRef<HTMLInputElement>(null);
    const autoFocusMessageInput = usePreference<boolean>(preferenceKeys.autoFocusMessageInput, true);
    const typingIndicators = usePreference<boolean>(
        clientId ? preferenceKeys.accountPrivacyTypingIndicators(clientId) : "account.none.privacy.typing_indicators",
        true,
    );
    const { surfaceProps, containerRef, members, loadMembers, gifCommandState, slashCommandDraft,
        changeEditor, closePickers, setEmojiPickerOpen, setGifPickerOpen } = useComposerInput({
        clientId, roomId, editorRef, text, cursorPosition, setText, effectiveEmojiEntries, emoticonMap, customGifResults, permissions, readOnly: !writable,
    });
    const joinRoomAddress = useMemo(
        () => getJoinCommandRoomAddress(slashCommandDraft),
        [slashCommandDraft],
    );
    const joinPreviewKey = useMemo(
        () => joinRoomAddress ? getJoinPreviewKey(clientId, joinRoomAddress) : null,
        [clientId, joinRoomAddress],
    );
    const joinPreviewRequestRef = useRef(0);
    const [joinPreviewState, setJoinPreviewState] = useState<JoinCommandPreviewState>({
        status: "idle",
        key: null,
    });
    useEffect(() => {
        if (!joinRoomAddress || !joinPreviewKey) {
            joinPreviewRequestRef.current += 1;
            setJoinPreviewState({ status: "idle", key: null });
            return;
        }

        const requestId = joinPreviewRequestRef.current + 1;
        joinPreviewRequestRef.current = requestId;
        setJoinPreviewState((current) => (
            current.key === joinPreviewKey && current.status === "valid"
                ? current
                : {
                    status: "loading",
                    key: joinPreviewKey,
                    clientId,
                    roomAddress: joinRoomAddress,
                }
        ));

        const timeoutId = setTimeout(() => {
            roomBridge.previewRoomByAddress(joinRoomAddress, clientId)
                .then((preview) => {
                    if (joinPreviewRequestRef.current !== requestId) return;
                    setJoinPreviewState({
                        status: "valid",
                        key: joinPreviewKey,
                        clientId,
                        roomAddress: joinRoomAddress,
                        preview,
                    });
                })
                .catch((error) => {
                    if (joinPreviewRequestRef.current !== requestId) return;
                    setJoinPreviewState({
                        status: "invalid",
                        key: joinPreviewKey,
                        clientId,
                        roomAddress: joinRoomAddress,
                        message: error instanceof Error ? error.message : String(error),
                    });
                });
        }, JOIN_PREVIEW_DEBOUNCE_MS);

        return () => {
            clearTimeout(timeoutId);
            if (joinPreviewRequestRef.current === requestId) {
                joinPreviewRequestRef.current += 1;
            }
        };
    }, [clientId, joinPreviewKey, joinRoomAddress, roomId]);
    const slashCommandParameterMetadata = useMemo<SlashCommandParameterRenderMetadataMap | undefined>(() => {
        if (!joinPreviewKey || joinPreviewState.key !== joinPreviewKey) return undefined;
        if (joinPreviewState.status === "valid") {
            return new Map([[
                "roomAddress",
                {
                    state: "valid",
                    hint: getJoinPreviewDisplayName(joinPreviewState.preview),
                },
            ]]);
        }
        if (joinPreviewState.status === "loading" || joinPreviewState.status === "invalid") {
            return new Map([[
                "roomAddress",
                {
                    state: joinPreviewState.status,
                    hint: null,
                },
            ]]);
        }
        return undefined;
    }, [joinPreviewKey, joinPreviewState]);

    const sendSafeCustomEmoji = useMemo(
        () => buildSendSafeCustomEmojiMap(effectiveEmojiEntries),
        [effectiveEmojiEntries],
    );
    const sendMessage = useCallback(
        async (
            body: string,
            options?: {
                formattedBody?: string | null;
                replyToEventId?: string;
                mentionedUserIds?: string[];
                isEmote?: boolean;
            },
        ) => {
            if (!posting.allowed) throw new Error(t("timeline.composer.postingRestricted", { defaultValue: "You don’t have permission to post in this room." }));
            const eventId = options?.isEmote
                ? await roomBridge.sendMessage(
                    clientId,
                    roomId,
                    body,
                    options.formattedBody ?? null,
                    options.replyToEventId ?? null,
                    options.mentionedUserIds ?? [],
                    true,
                )
                : await roomBridge.sendMessage(
                    clientId,
                    roomId,
                    body,
                    options?.formattedBody ?? null,
                    options?.replyToEventId ?? null,
                    options?.mentionedUserIds ?? [],
                );
            onMessageSent?.();
            if (eventId) {
                void openTimeline(clientId, roomId, { forceRefresh: true }).catch(() => undefined);
            }
            return eventId;
        },
        [clientId, onMessageSent, openTimeline, posting, roomId, t],
    );
    const uploadAttachment = useCallback(
        (
            file: File,
            signal?: AbortSignal,
            options?: {
                skipMetadataStripping?: boolean;
                onProgress?: (progress: AttachmentUploadProgressState) => void;
            },
        ) =>
            uploadComposerAttachment({
                clientId,
                roomId,
                file,
                signal,
                ...(options?.skipMetadataStripping ? { skipMetadataStripping: true } : {}),
                ...(options?.onProgress ? { onProgress: options.onProgress } : {}),
            }),
        [clientId, roomId],
    );
    const getMediaUploadConfig = useCallback(
        () => roomBridge.getMediaUploadConfig(clientId),
        [clientId],
    );
    const sendUploadedAttachment = useCallback(
        (
            attachment: Parameters<typeof sendComposerUploadedAttachment>[0]["attachment"],
            options: {
                replyToEventId: string | null;
                caption?: string | null;
                formattedCaption?: string | null;
                mentionedUserIds?: string[];
            },
        ) => {
            if (!posting.allowed) throw new Error(t("timeline.composer.postingRestricted", { defaultValue: "You don’t have permission to post in this room." }));
            return sendComposerUploadedAttachment({
                clientId,
                roomId,
                attachment,
                replyToEventId: options.replyToEventId,
                caption: options.caption,
                formattedCaption: options.formattedCaption,
                mentionedUserIds: options.mentionedUserIds,
                onMessageSent,
                openTimeline,
            });
        },
        [clientId, onMessageSent, openTimeline, posting, roomId, t],
    );
    const {
        pendingAttachments,
        getPendingAttachments,
        arePendingAttachmentsReady,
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
    } = useComposerAttachments({
        clientId,
        roomId,
        editorRef,
        closePickers,
        getMediaUploadConfig,
        uploadAttachment,
        sendUploadedAttachment,
        onClearReply: () => undefined,
        onScrollToBottom,
    });

    const replyingToId = replyingTo?.remote_event_id ?? null;
    useEffect(() => {
        if (replyingToId !== null) editorRef.current?.focus();
    }, [replyingToId]);

    const suspendAutoFocusRef = useRef(suspendAutoFocus);
    useLayoutEffect(() => {
        suspendAutoFocusRef.current = suspendAutoFocus;
    }, [suspendAutoFocus]);

    useEffect(() => {
        if (!writable || !autoFocusMessageInput.value || suspendAutoFocusRef.current) return;
        const frame = requestAnimationFrame(() => {
            if (suspendAutoFocusRef.current) return;
            if (containerRef.current?.closest("[inert]")) return;
            const active = document.activeElement;
            if (active instanceof Element && active.closest("[data-room-side-panel], [role='dialog'], [role='alertdialog']")) {
                return;
            }
            editorRef.current?.focus();
        });
        return () => cancelAnimationFrame(frame);
    }, [autoFocusMessageInput.value, containerRef, roomId, writable]);

    useImperativeHandle(ref, () => ({ addAttachmentFiles(files) {
        if (posting.allowed) addPendingAttachmentFiles(files);
    } }), [addPendingAttachmentFiles, posting]);

    const {
        handleSend,
        handleEditorChange,
        handleSendGif,
        stopTypingIndicator,
        isSlashCommandSubmitting,
    } = useComposerSendFlow({
        text,
        setText,
        members,
        loadMembers,
        customEmoji: sendSafeCustomEmoji,
        replyingToEventId: replyingTo?.remote_event_id ?? undefined,
        clientId,
        roomId,
        gifSearchUrl: surfaceProps.gifSearchUrl,
        typingIndicatorsEnabled: writable && typingIndicators.value,
        onMessageAccepted,
        onReplyAccepted,
        sendMessage,
        setEmojiPickerOpen: (open) => setEmojiPickerOpen(open),
        setGifPickerOpen: (open) => setGifPickerOpen(open),
        onClearReply,
        onScrollToBottom,
        editorRef,
    });
    const handleSendCompactGif = useCallback(async (gif: GifSearchResult) => {
        stopTypingIndicator();
        await handleSendGif(gif, true);
    }, [handleSendGif, stopTypingIndicator]);

    const canSendText = Boolean(text.trim()) && gifCommandState === null;
    const canSendAttachments = pendingAttachments.length > 0 && arePendingAttachmentsReady;
    const executableDraft = defaultSlashCommandController.getDraft(text.trim())?.command.behavior === "execute";
    const canSend = writable && !isSlashCommandSubmitting && !isSendingAttachment && (executableDraft ||
        (!isUploadingAttachment && !hasBlockingAttachmentFailures && (canSendText || canSendAttachments)));
    const { canEditPreviousMessage, handleEditShortcut } = useComposerEditShortcut({
        text,
        pendingAttachmentCount: pendingAttachments.length,
        isUploadingAttachment,
        editingEventId,
        lastEditableOwnEvent,
        closePickers,
        onBeginEditPreviousMessage,
        onFocusActiveEdit,
        onClearReply,
    });

    const sendComposerAttachmentsBatch = useCallback(async (attachments: typeof pendingAttachments) => {
        const replyToEventId = replyingTo?.remote_event_id ?? null;
        const body = text.trim();
        const isExecutableSlashDraft = defaultSlashCommandController.getDraft(body)?.command.behavior === "execute";
        const canSendCaptionedAttachment = attachments.length === 1
            && Boolean(body)
            && gifCommandState === null
            && !isExecutableSlashDraft;

        if (canSendCaptionedAttachment) {
            const payloadMembers = composerBodyMayContainMention(body)
                ? await loadMembers()
                : members;
            const resolvedPolicy = await resolveUrlCleanupPolicy(clientId);
            const payload = buildComposerMessagePayload(body, payloadMembers, sendSafeCustomEmoji, { urlCleanupPolicy: resolvedPolicy });
            const sent = await sendPendingAttachments(attachments, {
                replyToEventId,
                caption: payload.body,
                formattedCaption: payload.formattedBody,
                mentionedUserIds: payload.mentionedUserIds,
            });
            if (sent) {
                onMessageAccepted();
                setEmojiPickerOpen(false);
                setGifPickerOpen(false);
                stopTypingIndicator();
            }
            return;
        }

        const sent = await sendPendingAttachments(attachments, {
            replyToEventId,
            ...(body && gifCommandState === null && !isExecutableSlashDraft
                ? {
                    beforeSendAttachments: async () => {
                        await handleSend();
                    },
                }
                : {}),
        });
        if (sent) onReplyAccepted();
    }, [
        clientId,
        gifCommandState,
        handleSend,
        loadMembers,
        members,
        onMessageAccepted,
        onReplyAccepted,
        replyingTo?.remote_event_id,
        sendPendingAttachments,
        sendSafeCustomEmoji,
        setEmojiPickerOpen,
        setGifPickerOpen,
        stopTypingIndicator,
        text,
    ]);

    const handleComposerSendOnce = useCallback(async () => {
        if (!canSend) return;
        if (executableDraft) {
            await handleSend();
            return;
        }
        const attachments = getPendingAttachments();
        if (attachments.length > 0) {
            await sendComposerAttachmentsBatch(attachments);
            return;
        }
        if (text.trim() && gifCommandState === null) {
            await handleSend();
        }
    }, [
        canSend,
        executableDraft,
        getPendingAttachments,
        gifCommandState,
        handleSend,
        sendComposerAttachmentsBatch,
        text,
    ]);

    const composerSending = useRef(false);
    const sendComposerAttachmentsBatchRef = useRef(sendComposerAttachmentsBatch);
    sendComposerAttachmentsBatchRef.current = sendComposerAttachmentsBatch;

    const handleComposerSend = useCallback(async () => {
        if (composerSending.current) return;
        composerSending.current = true;
        try { await handleComposerSendOnce(); }
        catch (error) { toast.error(error instanceof Error ? error.message : String(error)); }
        finally { composerSending.current = false; }
    }, [handleComposerSendOnce]);

    const finishSendIfAttachmentsReady = useCallback(async () => {
        if (composerSending.current || !writable || isSlashCommandSubmitting) return;
        const latest = getPendingAttachments();
        if (latest.length === 0 || latest.some((item) => item.status !== "uploaded" || !item.uploaded)) {
            return;
        }
        composerSending.current = true;
        try {
            await sendComposerAttachmentsBatchRef.current(latest);
        } catch (error) {
            toast.error(error instanceof Error ? error.message : String(error));
        } finally {
            composerSending.current = false;
        }
    }, [getPendingAttachments, isSlashCommandSubmitting, writable]);

    const handleSendPendingAttachmentWithoutMetadata = useCallback((id: string) => {
        void sendPendingAttachmentWithoutMetadata(id).then((uploaded) => {
            if (uploaded) void finishSendIfAttachmentsReady();
        });
    }, [finishSendIfAttachmentsReady, sendPendingAttachmentWithoutMetadata]);

    const handleSendMetadataFailedAttachmentsAnyway = useCallback(() => {
        void sendMetadataFailedAttachmentsAnyway().then((allUploaded) => {
            if (allUploaded) void finishSendIfAttachmentsReady();
        });
    }, [finishSendIfAttachmentsReady, sendMetadataFailedAttachmentsAnyway]);

    return (
        <div ref={containerRef} data-message-composer="room" className={cn("relative shrink-0 px-2", writable && "pb-2")}>
            <ComposerDraftStatus clientId={clientId} roomId={roomId} />
            <ComposerAccessNotice access={access} clientId={clientId} roomId={roomId} replacementAction={replacementAction} />
            {writable && <>
            {replyingTo && <ComposerReplyBanner replyingTo={replyingTo} onClearReply={onClearReply} />}
            <ImageUploadErrorBanner
                error={attachmentError}
                canSendAnyway={hasMetadataBypassableFailures}
                disabled={isSendingAttachment || isUploadingAttachment}
                onSendAnyway={handleSendMetadataFailedAttachmentsAnyway}
                className="mb-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
            />
            <ComposerAttachmentTray
                state={{
                    attachments: pendingAttachments,
                    isSending: isSendingAttachment,
                    isUploading: isUploadingAttachment,
                    canCancelUpload: true,
                }}
                actions={{
                    onClearPreview: clearPendingAttachmentPreview,
                    onRemove: removePendingAttachment,
                    onRetryUpload: (id) => { void retryPendingAttachmentUpload(id); },
                    onUploadWithoutMetadataStripping: handleSendPendingAttachmentWithoutMetadata,
                }}
            />

            <ComposerInputSurface attachmentTargetKey={JSON.stringify([clientId, roomId])} clientId={clientId}
                {...surfaceProps}
                attachmentInputRef={attachmentInputRef}
                slashCommandParameterMetadata={slashCommandParameterMetadata}
                isUploadingAttachment={isUploadingAttachment}
                canSend={canSend}
                isSending={isSlashCommandSubmitting || isSendingAttachment || isUploadingAttachment}
                canEditPreviousMessage={canEditPreviousMessage}
                onValueChange={(next, cursor) => changeEditor(next, cursor, handleEditorChange)}
                onSubmit={() => { void handleComposerSend(); }}
                onEditPreviousMessage={handleEditShortcut}
                onAttachmentInputChange={handleAttachmentInputChange}
                onPasteFiles={addPendingAttachmentFiles}
                onSelectGif={(gif) => handleSendGif(gif).catch((error: unknown) => { toast.error(error instanceof Error ? error.message : String(error)); })}
                onSelectCompactGif={handleSendCompactGif}
            />
            </>}
        </div>
    );
});
