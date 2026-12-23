import type { TimelineEventData } from "@/core/types";

type JsonObject = Partial<{ [key: string]: unknown }>;

function asJsonObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function eventIsReplacement(event: TimelineEventData): boolean {
  const raw = asJsonObject(event.raw_json);
  const content = asJsonObject(raw?.content);
  const relatesTo = asJsonObject(content?.["m.relates_to"]);
  return relatesTo?.rel_type === "m.replace";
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
