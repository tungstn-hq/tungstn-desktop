import { useCallback } from "react";
import type { TimelineEventData } from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { changeDraft, draftKey, useDraftStore } from "@/features/timeline/state/draft-store";

export function useTimelineReplyState(roomId: string) {
  const clientId = useClientStore((state) => state.activeClientId) ?? "";
  const replyingTo = useDraftStore((state) => state.entries[draftKey(clientId, roomId)]?.draft.reply ?? null);
  const handleReply = useCallback((event: TimelineEventData) => {
    if (!event.remote_event_id) return;
    changeDraft(clientId, roomId, { reply: { remote_event_id: event.remote_event_id, sender_id: event.sender_id, sender_name: event.sender_name } });
  }, [clientId, roomId]);
  const handleClearReply = useCallback(() => changeDraft(clientId, roomId, { reply: null }), [clientId, roomId]);
  return { replyingTo, handleReply, handleClearReply };
}
