import { useCallback, useEffect, useMemo, useState, type RefObject } from "react";
import * as roomBridge from "@/core/bridge/rooms";
import type { TimelineEventData } from "@/core/types";
import type { TimelineOpenAction } from "@/features/timeline/state/timeline-store-access";
import {
  buildComposerMessagePayload,
  composerBodyMayContainMention,
  type ComposerCustomEmoji,
} from "../../../model/composer-mentions";
import { canEditTimelineTextEvent } from "../../../model/edit-eligibility";
import { useLazyRoomMembers } from "../../composer/hooks/use-room-members";
import type { TimelinePanelHandle } from "../../messages/timeline-panel";
import { resolveUrlCleanupPolicy } from "../../../model/url-cleanup/use-url-cleanup-policy";

export function useTimelineMessageEditing({
  clientId,
  events,
  hitEnd,
  onClearReply,
  openTimeline,
  ownUserId,
  roomId,
  sendSafeCustomEmoji,
  timelinePanelRef,
  thread,
  canEdit = true,
}: {
  clientId: string;
  events: TimelineEventData[];
  hitEnd: boolean;
  onClearReply: () => void;
  openTimeline?: TimelineOpenAction;
  thread?: { view: import("@/core/types").TimelineView; generation?: number };
  canEdit?: boolean;
  ownUserId: string | null;
  roomId: string;
  sendSafeCustomEmoji: ReadonlyMap<string, ComposerCustomEmoji>;
  timelinePanelRef: RefObject<TimelinePanelHandle | null>;
}) {
  const [editingEventId, setEditingEventId] = useState<string | null>(null);
  const {
    members: editMembers,
    isLoading: editMembersLoading,
    loadMembers: loadEditMembers,
  } = useLazyRoomMembers(clientId, roomId);

  const editMentionLabelMap = useMemo(
    () => new Map(
      editMembers.map((member) => [
        member.user_id,
        member.display_name?.trim() || member.user_id,
      ]),
    ),
    [editMembers],
  );

  const lastEditableOwnEvent = useMemo(() => {
    if (!canEdit || !hitEnd) return null;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (canEditTimelineTextEvent(event, ownUserId)) return event;
    }
    return null;
  }, [canEdit, events, hitEnd, ownUserId]);

  useEffect(() => {
    setEditingEventId(null);
  }, [clientId, roomId]);

  useEffect(() => {
    if (!editingEventId) return;
    const editingEvent = events.find((event) => event.remote_event_id === editingEventId);
    if (!editingEvent || !canEditTimelineTextEvent(editingEvent, ownUserId)) {
      setEditingEventId(null);
    }
  }, [editingEventId, events, ownUserId]);

  const handleBeginEditPreviousMessage = useCallback((event: TimelineEventData) => {
    if (!canEdit || !canEditTimelineTextEvent(event, ownUserId)) return;
    const eventId = event.remote_event_id;
    setEditingEventId(eventId);
    onClearReply();
    window.requestAnimationFrame(() => {
      timelinePanelRef.current?.scrollToEvent(eventId, { smooth: false });
    });
  }, [canEdit, onClearReply, ownUserId, timelinePanelRef]);

  const handleFocusActiveMessageEdit = useCallback((eventId: string) => {
    timelinePanelRef.current?.scrollToEvent(eventId, { smooth: false });
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        timelinePanelRef.current?.findRow?.(eventId)
          ?.querySelector<HTMLElement>('[data-command-target="composer-input"]')
          ?.focus();
      });
    });
  }, [timelinePanelRef]);

  const handleCancelMessageEdit = useCallback(() => {
    setEditingEventId(null);
    if (editingEventId) window.requestAnimationFrame(() => timelinePanelRef.current?.findRow?.(editingEventId)?.focus({ preventScroll: true }));
  }, [editingEventId, timelinePanelRef]);

  const handleSaveMessageEdit = useCallback(async (event: TimelineEventData, body: string) => {
    const targetEventId = event.remote_event_id;
    if (!clientId || !targetEventId || !canEdit) return;

    const payloadMembers = composerBodyMayContainMention(body)
      ? await loadEditMembers()
      : editMembers;
    const urlCleanupPolicy = await resolveUrlCleanupPolicy(clientId);
    const payload = buildComposerMessagePayload(body, payloadMembers, sendSafeCustomEmoji, { urlCleanupPolicy });
    if (thread) {
      if (thread.generation === undefined) throw new Error("Thread is unavailable");
      await roomBridge.applyThreadReplyAction(thread.view, thread.generation, targetEventId, { kind: "edit",
        body: payload.body, formatted_body: payload.formattedBody, mentioned_user_ids: payload.mentionedUserIds });
      handleCancelMessageEdit();
      return;
    }
    const editEventId = await roomBridge.sendMessageEdit(
      clientId,
      roomId,
      targetEventId,
      payload.body,
      payload.formattedBody,
      payload.mentionedUserIds,
      event.mentioned_user_ids,
    );
    setEditingEventId(null);
    if (editEventId && openTimeline) {
      await openTimeline(clientId, roomId, { forceRefresh: true });
    }
  }, [canEdit, clientId, editMembers, handleCancelMessageEdit, loadEditMembers, openTimeline, roomId, sendSafeCustomEmoji, thread]);

  return {
    editMembers,
    editMembersLoading,
    editMentionLabelMap,
    editingEventId,
    handleBeginEditPreviousMessage,
    handleCancelMessageEdit,
    handleFocusActiveMessageEdit,
    handleSaveMessageEdit,
    lastEditableOwnEvent,
    loadEditMembers,
  };
}
