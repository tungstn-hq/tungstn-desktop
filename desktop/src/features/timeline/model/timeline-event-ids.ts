import type { TimelineEventData } from "@/core/types";

export function timelineEventLookupIds(event: TimelineEventData): string[] {
  const ids = [
    event.timeline_item_id,
    event.event_or_transaction_id,
    event.remote_event_id,
    event.transaction_id,
  ].filter((id): id is string => Boolean(id));

  return Array.from(new Set(ids));
}
