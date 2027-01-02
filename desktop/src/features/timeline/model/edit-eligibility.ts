import type { TimelineEventData } from "@/core/types";

function eventIsReplacement(event: TimelineEventData): boolean {
  return event.is_replacement === true;
}

export function canEditTimelineTextEvent(
  event: TimelineEventData | null | undefined,
  ownUserId: string | null | undefined,
): event is TimelineEventData & { remote_event_id: string } {
  return Boolean(
    event
    && ownUserId
    && event.sender_id === ownUserId
    && event.remote_event_id
    && event.is_remote
    && event.local_send_state === null
    && event.status === "Synced"
    && !event.is_redacted
    && event.content.type === "Text"
    && !eventIsReplacement(event),
  );
}
