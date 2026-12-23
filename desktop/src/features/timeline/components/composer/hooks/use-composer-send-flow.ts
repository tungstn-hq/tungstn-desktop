import { useCallback, useEffect, useRef, type RefObject } from "react";
import * as roomBridge from "@/core/bridge/rooms";
import type { MemberInfo, RoomAccessPreview } from "@/core/types";
import {
  buildComposerMessagePayload,
  composerBodyMayContainMention,
  type ComposerCustomEmoji,
} from "../../../model/composer-mentions";
import type { GifSearchResult } from "../gif-picker";
import type { ComposerEditorHandle } from "../composer-editor-handle";
import { useComposerSlashExecution } from "./use-composer-slash-execution";
import { defaultSlashCommandController, type SlashCommandExecutionResult } from "../composer-slash-commands";
import { shouldSendTypingNoticeForDraft } from "../../../model/composer-slash-hygiene";
import { prepareSentRemoteGifPreview } from "../gif-picker-origin-policy";
import { resolveUrlCleanupPolicy } from "../../../model/url-cleanup/use-url-cleanup-policy";

const MAX_LENGTH = 2000;

interface UseComposerSendFlowArgs {
  text: string;
  onMessageAccepted?: () => void;
  onReplyAccepted?: () => void;
  setText: (value: string, cursorPosition?: number) => void;
  members: MemberInfo[];
  loadMembers: () => Promise<MemberInfo[]>;
  customEmoji: ReadonlyMap<string, ComposerCustomEmoji>;
  replyingToEventId?: string;
  clientId: string;
  roomId: string;
  gifSearchUrl?: string | null;
  typingIndicatorsEnabled: boolean;
  sendMessage: (
    body: string,
    options?: {
      formattedBody?: string | null;
      replyToEventId?: string;
      mentionedUserIds?: string[];
      isEmote?: boolean;
    },
  ) => Promise<string>;
  previewRoomByAddress?: (address: string, clientId?: string | null) => Promise<RoomAccessPreview>;
  joinRoomByAddress?: (address: string, clientId?: string | null) => Promise<string>;
  submitRoomJoin?: (address: string) => SlashCommandExecutionResult | Promise<SlashCommandExecutionResult>;
  setEmojiPickerOpen: (open: boolean) => void;
  setGifPickerOpen: (open: boolean) => void;
  onClearReply: () => void;
  onScrollToBottom: () => void;
  editorRef: RefObject<ComposerEditorHandle | null>;
}

interface UseComposerSendFlowResult {
  handleSend: () => Promise<void>;
  handleEditorChange: (nextValue: string, nextCursorPosition: number) => void;
  handleSendGif: (gif: GifSearchResult, consumeDraft?: boolean) => Promise<void>;
  stopTypingIndicator: () => void;
  isSlashCommandSubmitting: boolean;
}

export function useComposerSendFlow({
  text,
  onMessageAccepted,
  onReplyAccepted,
  setText,
  members,
  loadMembers,
  customEmoji,
  replyingToEventId,
  clientId,
  roomId,
  gifSearchUrl = null,
  typingIndicatorsEnabled,
  sendMessage,
  previewRoomByAddress = roomBridge.previewRoomByAddress,
  joinRoomByAddress = roomBridge.joinRoomByAddress,
  submitRoomJoin,
  setEmojiPickerOpen,
  setGifPickerOpen,
  onClearReply,
  onScrollToBottom,
  editorRef,
}: UseComposerSendFlowArgs): UseComposerSendFlowResult {
  const typingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const typingActiveRef = useRef(false);

  const stopTypingIndicator = useCallback(() => {
    if (typingTimerRef.current) {
      clearTimeout(typingTimerRef.current);
      typingTimerRef.current = null;
    }
    if (typingActiveRef.current) {
      typingActiveRef.current = false;
      roomBridge.sendTypingNotice(clientId, roomId, false).catch(() => {});
    }
  }, [clientId, roomId]);

  const sendFormattedMessage = useCallback(async (body: string, isEmote = false) => {
    const payloadMembers = composerBodyMayContainMention(body)
      ? await loadMembers()
      : members;
    const urlCleanupPolicy = await resolveUrlCleanupPolicy(clientId);
    const payload = buildComposerMessagePayload(body, payloadMembers, customEmoji, { urlCleanupPolicy });
    stopTypingIndicator();
    await sendMessage(payload.body, {
      formattedBody: payload.formattedBody,
      replyToEventId: replyingToEventId,
      mentionedUserIds: payload.mentionedUserIds,
      ...(isEmote ? { isEmote: true } : {}),
    });
    if (onMessageAccepted) onMessageAccepted();
    else { setText(""); onClearReply(); }
    setEmojiPickerOpen(false);
    setGifPickerOpen(false);
    onScrollToBottom();
    stopTypingIndicator();
  }, [
    clientId,
    customEmoji,
    loadMembers,
    members,
    onClearReply,
    onMessageAccepted,
    onScrollToBottom,
    replyingToEventId,
    sendMessage,
    setEmojiPickerOpen,
    setGifPickerOpen,
    setText,
    stopTypingIndicator,
  ]);

  const sendEmoteMessage = useCallback(
    (body: string) => sendFormattedMessage(body, true),
    [sendFormattedMessage],
  );

  const { executeSlashCommand, isSlashCommandSubmitting } = useComposerSlashExecution(
    clientId,
    roomId,
    editorRef,
    {
      previewRoomByAddress,
      joinRoomByAddress,
      sendEmoteMessage,
      submitRoomJoin,
    },
  );

  const handleSendOnce = useCallback(async () => {
    const body = text.trim();
    if (!body) return;

    const slashCommandDraft = defaultSlashCommandController.getDraft(body);
    if (slashCommandDraft?.command.behavior === "execute") {
      const result = await executeSlashCommand(slashCommandDraft);
      if (result.ok && !result.draftHandled) {
        if (onMessageAccepted) onMessageAccepted(); else setText("");
        setEmojiPickerOpen(false);
        setGifPickerOpen(false);
        stopTypingIndicator();
        if (slashCommandDraft.command.id === "join") {
          requestAnimationFrame(() => editorRef.current?.focus({ preventScroll: true }));
        }
      }
      return;
    }

    await sendFormattedMessage(body, false);
  }, [
    editorRef,
    executeSlashCommand,
    onMessageAccepted,
    sendFormattedMessage,
    setEmojiPickerOpen,
    setGifPickerOpen,
    setText,
    stopTypingIndicator,
    text,
  ]);

  const handleEditorChange = useCallback((nextValue: string, nextCursorPosition: number) => {
    const nextText = nextValue.slice(0, MAX_LENGTH);
    const contentChanged = nextText !== text;

    setText(nextText, Math.min(nextCursorPosition, nextText.length));
    setEmojiPickerOpen(false);
    setGifPickerOpen(false);

    if (!contentChanged) return;

    if (typingTimerRef.current) {
      clearTimeout(typingTimerRef.current);
      typingTimerRef.current = null;
    }
    if (!typingIndicatorsEnabled) return;

    if (!shouldSendTypingNoticeForDraft(nextText)) {
      stopTypingIndicator();
      return;
    }

    typingActiveRef.current = true;
    roomBridge.sendTypingNotice(clientId, roomId, true).catch(() => {});
    typingTimerRef.current = setTimeout(() => {
      typingActiveRef.current = false;
      roomBridge.sendTypingNotice(clientId, roomId, false).catch(() => {});
      typingTimerRef.current = null;
    }, 4000);
  }, [
    clientId,
    roomId,
    setEmojiPickerOpen,
    setGifPickerOpen,
    setText,
    stopTypingIndicator,
    text,
    typingIndicatorsEnabled,
  ]);

  const handleSendGif = useCallback(async (gif: GifSearchResult, consumeDraft = false) => {
    if (clientId) {
      prepareSentRemoteGifPreview({
        clientId,
        previewUrl: gif.previewUrl,
        fullResUrl: gif.fullResUrl,
        customSearchUrl: gifSearchUrl,
      });
    }
    await sendMessage(gif.fullResUrl, { replyToEventId: replyingToEventId });
    setEmojiPickerOpen(false);
    setGifPickerOpen(false);
    if (consumeDraft && onMessageAccepted) onMessageAccepted();
    else if (onReplyAccepted) onReplyAccepted();
    else onClearReply();
    onScrollToBottom();
    requestAnimationFrame(() => {
      editorRef.current?.focus();
    });
  }, [
    clientId,
    editorRef,
    gifSearchUrl,
    onMessageAccepted,
    onReplyAccepted,
    onClearReply,
    onScrollToBottom,
    replyingToEventId,
    sendMessage,
    setEmojiPickerOpen,
    setGifPickerOpen,
  ]);

  useEffect(() => {
    if (!clientId || typingIndicatorsEnabled) return;
    stopTypingIndicator();
  }, [clientId, roomId, stopTypingIndicator, typingIndicatorsEnabled]);

  useEffect(() => () => {
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
  }, []);

  const sending = useRef(false);
  const handleSend = useCallback(async () => {
    if (sending.current) return;
    sending.current = true;
    try { await handleSendOnce(); } finally { sending.current = false; }
  }, [handleSendOnce]);

  return {
    handleSend,
    handleEditorChange,
    handleSendGif,
    stopTypingIndicator,
    isSlashCommandSubmitting,
  };
}
