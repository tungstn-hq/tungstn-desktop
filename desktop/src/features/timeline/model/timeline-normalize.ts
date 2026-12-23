import type { TimelineEventData, TimelineItemData } from "@/core/types";

const INTERN_POOL_MAX = 50_000;
const internPool = new Map<string, string>();

function internString(value: string): string {
  const existing = internPool.get(value);
  if (existing !== undefined) return existing;
  internPool.set(value, value);
  if (internPool.size > INTERN_POOL_MAX) internPool.clear();
  return value;
}

export function normalizeEvent(event: TimelineEventData): TimelineEventData {
  event.timeline_item_id = internString(event.timeline_item_id);
  event.event_or_transaction_id = internString(event.event_or_transaction_id);
  event.remote_event_id = event.remote_event_id ? internString(event.remote_event_id) : null;
  event.transaction_id = event.transaction_id ? internString(event.transaction_id) : null;
  event.sender_id = internString(event.sender_id);
  event.sender_name = internString(event.sender_name);
  event.sender_avatar_url = event.sender_avatar_url ? internString(event.sender_avatar_url) : null;
  event.reply_to_event_id = event.reply_to_event_id ? internString(event.reply_to_event_id) : null;
  if (event.reply_details?.state === "Ready") {
    const reply = event.reply_details.event;
    reply.sender_id = internString(reply.sender_id);
    reply.sender_name = internString(reply.sender_name);
    reply.sender_avatar_url = reply.sender_avatar_url
      ? internString(reply.sender_avatar_url)
      : null;
  }
  if (event.reactions.length > 0) {
    event.reactions = event.reactions.map((reaction) => ({
      ...reaction,
      key: internString(reaction.key),
    }));
  }
  return event;
}

export function normalizeTimelineItem(item: TimelineItemData): TimelineItemData {
  switch (item.type) {
    case "Event":
      item.event = normalizeEvent(item.event);
      return item;
    case "DateDivider":
    case "ReadMarker":
    case "TimelineStart":
      item.timeline_item_id = internString(item.timeline_item_id);
      return item;
  }
}

export function timelineItemId(item: TimelineItemData): string {
  return item.type === "Event" ? item.event.timeline_item_id : item.timeline_item_id;
}

export function eventItems(items: TimelineItemData[]): TimelineEventData[] {
  const events: TimelineEventData[] = [];
  for (const item of items) {
    if (item.type === "Event") events.push(item.event);
  }
  return events;
}

export function clearTimelineInternPool(): void {
  internPool.clear();
}
