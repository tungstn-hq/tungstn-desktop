import { useCallback, useRef, useState, type RefObject } from "react";
import { toast } from "sonner";
import * as roomBridge from "@/core/bridge/rooms";
import type { RoomAccessPreview } from "@/core/types";
import { useContextActionHost } from "@/features/context-actions";
import { useJoinOperationStore } from "@/features/navigation";
import { useIgnoredUsersStore } from "@/stores/ignored-users-store";
import { useRoomStore } from "@/stores/room-store";
import { focusJoinedRoomOrSpace } from "../composer-join-navigation";
import type { ComposerEditorHandle } from "../composer-editor-handle";
import type {
  SlashCommandDraft,
  SlashCommandExecutionResult,
} from "../composer-slash-commands";

export interface UseComposerSlashExecutionOptions {
  banRoomUser?: (clientId: string, roomId: string, userId: string, reason?: string | null) => Promise<void>;
  joinRoomByAddress?: (address: string, clientId?: string | null) => Promise<string>;
  kickRoomUser?: (clientId: string, roomId: string, userId: string, reason?: string | null) => Promise<void>;
  previewRoomByAddress?: (address: string, clientId?: string | null) => Promise<RoomAccessPreview>;
  sendEmoteMessage?: (body: string) => Promise<void>;
  submitRoomJoin?: (address: string) => SlashCommandExecutionResult | Promise<SlashCommandExecutionResult>;
}

export interface SlashCommandExecutionOutcome {
  ok: boolean;
  draftHandled: boolean;
}

const unavailableEmoteSend = async () => {
  throw new Error("Sending emote messages is unavailable here.");
};

export function useComposerSlashExecution(
  clientId: string,
  roomId: string,
  editorRef: RefObject<ComposerEditorHandle | null>,
  options: UseComposerSlashExecutionOptions = {},
) {
  const {
    banRoomUser = roomBridge.banRoomUser,
    joinRoomByAddress = roomBridge.joinRoomByAddress,
    kickRoomUser = roomBridge.kickRoomUser,
    previewRoomByAddress = roomBridge.previewRoomByAddress,
    sendEmoteMessage = unavailableEmoteSend,
    submitRoomJoin,
  } = options;
  const { openLeaveRoomDialog } = useContextActionHost();
  const ignoreUser = useIgnoredUsersStore(state => state.ignoreUser);
  const unignoreUser = useIgnoredUsersStore(state => state.unignoreUser);
  const pending = useRef(false);
  const [isSlashCommandSubmitting, setSubmitting] = useState(false);

  const defaultSubmitRoomJoin = useCallback((address: string): SlashCommandExecutionResult => {
    useJoinOperationStore.getState().startJoin({ clientId, address });
    return {};
  }, [clientId]);

  const executeSlashCommand = useCallback(async (draft: SlashCommandDraft): Promise<SlashCommandExecutionOutcome> => {
    if (pending.current) return { ok: false, draftHandled: false };
    const parsed = draft.command.parse(draft);
    if (!parsed.ok || !draft.command.execute) {
      toast.error(parsed.ok ? "Slash command is not executable." : parsed.message);
      return { ok: false, draftHandled: false };
    }
    const isNonBlockingJoin = draft.command.id === "join";
    pending.current = true;
    if (!isNonBlockingJoin) setSubmitting(true);
    try {
      const result = await draft.command.execute({
        clientId,
        roomId,
        banRoomUser,
        ignoreUser,
        joinRoomByAddress,
        kickRoomUser,
        previewRoomByAddress,
        focusJoinedRoomOrSpace,
        sendEmoteMessage,
        submitRoomJoin: submitRoomJoin ?? defaultSubmitRoomJoin,
        unignoreUser,
        confirmLeaveRoom(client, id) {
          const room = useRoomStore.getState().rooms.find(r => r.client_id === client && r.room_id === id && r.membership === "Joined");
          if (!room) throw new Error("That room is no longer available.");
          openLeaveRoomDialog(room, () => editorRef.current?.focus({ preventScroll: true }));
        },
      }, parsed.value);
      if (result.cancelled) {
        return { ok: false, draftHandled: false };
      }
      if (result.successMessage) toast.success(result.successMessage);
      return { ok: true, draftHandled: Boolean(result.draftHandled) };
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      return { ok: false, draftHandled: false };
    } finally {
      pending.current = false;
      if (!isNonBlockingJoin) setSubmitting(false);
    }
  }, [
    banRoomUser,
    clientId,
    defaultSubmitRoomJoin,
    editorRef,
    ignoreUser,
    joinRoomByAddress,
    kickRoomUser,
    openLeaveRoomDialog,
    previewRoomByAddress,
    roomId,
    sendEmoteMessage,
    submitRoomJoin,
    unignoreUser,
  ]);
  return { executeSlashCommand, isSlashCommandSubmitting };
}
