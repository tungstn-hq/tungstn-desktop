import { useComposerInput } from "./hooks/use-composer-input";
import { ComposerAccessNotice, usePostingGuard, type ComposerAccess, type RoomReplacementAction } from "./composer-access";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { ComposerDraftStatus, useComposerDraft } from "./hooks/use-composer-draft";
import { toast } from "sonner";
import type { DraftReply } from "@/core/platform/local-drafts";
import { forwardRef, useCallback, useRef, useEffect, useLayoutEffect, useMemo, useImperativeHandle } from "react";
import * as roomBridge from "@/core/bridge/rooms";
import { useContextActionHost } from "@/features/context-actions";
import { useJoinOperationStore } from "@/features/navigation";
import { useTimelineOpenAction } from "@/features/timeline/state/timeline-store-access";
import type { Permissions, TimelineEventData } from "@/core/types";
import type { GifSearchResult } from "./gif-picker";
import type { ComposerEditorHandle } from "./composer-editor-handle";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import type { EffectiveEmoticonEntry } from "../emoticons/room-emoticon-utils";
import { useComposerSendFlow } from "./hooks/use-composer-send-flow";
import { useComposerEditShortcut } from "./hooks/use-composer-edit-shortcut";
import { useComposerAttachments } from "./hooks/use-composer-attachments";
import { useComposerJoinPreview } from "./hooks/use-composer-join-preview";
import type { AttachmentUploadProgressState } from "./composer-attachments";
import { ComposerAttachmentTray } from "./composer-attachment-tray";
import { ComposerJoinPreviewStrip } from "./composer-join-preview-strip";
import { ComposerReplyBanner } from "./composer-reply-banner";
import { ComposerInputSurface } from "./composer-input-surface";
import { ImageUploadErrorBanner } from "@/shared/image-upload-error-banner";
import { buildSendSafeCustomEmojiMap } from "../../model/composer-mentions";
import { buildComposerMessagePayload, composerBodyMayContainMention } from "../../model/composer-rich-text/payload-builder";
import {
    prepareComposerAttachment,
    sendComposerUploadedAttachment,
    uploadComposerAttachment,
} from "./composer-send-attachment";
import { defaultSlashCommandController, type SlashCommandExecutionResult } from "./composer-slash-commands";
import { resolveUrlCleanupPolicy } from "../../model/url-cleanup/use-url-cleanup-policy";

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
    const { openJoinByAddress } = useContextActionHost();
    const { surfaceProps, containerRef, members, loadMembers, gifCommandState, slashCommandDraft,
        changeEditor, closePickers, setEmojiPickerOpen, setGifPickerOpen } = useComposerInput({
        clientId, roomId, editorRef, text, cursorPosition, setText, effectiveEmojiEntries, emoticonMap, customGifResults, permissions, readOnly: !writable,
    });
    const joinPreview = useComposerJoinPreview({
        clientId,
        roomId,
        text,
        slashCommandDraft,
        onValueChange: setText,
        onOpenJoinDialog: openJoinByAddress,
    });
    const submitRoomJoin = useCallback((roomAddress: string): SlashCommandExecutionResult => {
        if (joinPreview.isJoinCommand) {
            const submitted = joinPreview.submitJoin();
            return submitted ? {} : { cancelled: true };
        }
        useJoinOperationStore.getState().startJoin({ clientId, address: roomAddress });
        return {};
    }, [clientId, joinPreview]);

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
    const prepareAttachment = useCallback(
        (
            file: File,
            signal?: AbortSignal,
            options?: {
                onProgress?: (progress: AttachmentUploadProgressState) => void;
            },
        ) =>
            prepareComposerAttachment({
                file,
                signal,
                ...(options?.onProgress ? { onProgress: options.onProgress } : {}),
            }),
        [],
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
        prepareAttachment,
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
        submitRoomJoin,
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
    const handleJoinAnyway = useCallback(() => {
        if (!joinPreview.submitJoin({ forceJoin: true })) return;
        onMessageAccepted();
        setEmojiPickerOpen(false);
        setGifPickerOpen(false);
        stopTypingIndicator();
        requestAnimationFrame(() => editorRef.current?.focus({ preventScroll: true }));
    }, [joinPreview, onMessageAccepted, setEmojiPickerOpen, setGifPickerOpen, stopTypingIndicator]);
    const handleSelectNextSlashCommandParameter = useCallback(() => {
        if (joinPreview.tryCompleteHomeserverWithTab()) return "handled" as const;
        if (joinPreview.isJoinCommand) return false as const;
        return surfaceProps.onSelectNextSlashCommandParameter();
    }, [joinPreview, surfaceProps]);

    const canSendText = Boolean(text.trim()) && gifCommandState === null;
    const canSendAttachments = pendingAttachments.length > 0 && arePendingAttachmentsReady;
    const activeExecuteDraft = defaultSlashCommandController.getDraft(text.trim());
    const executableDraft = activeExecuteDraft?.command.behavior === "execute";
    const canExecuteActiveDraft = slashCommandDraft?.command.id === "join"
        ? joinPreview.canSubmit
        : executableDraft;
    const canSend = writable && !isSlashCommandSubmitting && !isSendingAttachment && (canExecuteActiveDraft ||
        (!executableDraft && !isUploadingAttachment && !hasBlockingAttachmentFailures && (canSendText || canSendAttachments)));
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
                className="mb-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive"
            />
            <ComposerAttachmentTray
                state={{
                    attachments: pendingAttachments,
                    isSending: isSendingAttachment,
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
                onSelectNextSlashCommandParameter={handleSelectNextSlashCommandParameter}
                attachmentInputRef={attachmentInputRef}
                slashCommandParameterMetadata={joinPreview.parameterMetadata}
                primaryAction={joinPreview.primaryAction}
                slashCommandOverlay={joinPreview.stripState ? (
                    <ComposerJoinPreviewStrip
                        state={joinPreview.stripState}
                        onRetry={joinPreview.retryPreview}
                        onJoinAnyway={handleJoinAnyway}
                        onOpenJoinDialog={openJoinByAddress}
                    />
                ) : null}
                onBeforeSlashCancel={joinPreview.dismissStrip}
                onShiftSlashSubmit={joinPreview.handleShiftSubmit}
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
