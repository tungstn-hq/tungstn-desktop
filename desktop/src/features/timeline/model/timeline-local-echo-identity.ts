import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { timelineEventLookupIds } from "./timeline-event-ids";

type JsonObject = Record<string, unknown>;

function asJsonObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

export function remoteEchoTransactionId(event: TimelineEventData): string | null {
  const raw = asJsonObject(event.raw_json);
  const unsigned = asJsonObject(raw?.unsigned);
  const transactionId = unsigned?.transaction_id;
  return typeof transactionId === "string" && transactionId.length > 0
    ? transactionId
    : null;
}

/** Replacement identity is intentionally separate from generic timeline lookup identity. */
export function remoteEchoReplacementLookupIds(event: TimelineEventData): string[] {
  if (!event.is_remote) return [];

  const ids = timelineEventLookupIds(event);
  const transactionId = remoteEchoTransactionId(event);
  if (transactionId) ids.push(transactionId, `$local:${transactionId}`);
  return Array.from(new Set(ids));
}

export function remoteEchoReplacementIds(items: TimelineItemData[]): Set<string> {
  return new Set(items.flatMap((item) => (
    item.type === "Event" ? remoteEchoReplacementLookupIds(item.event) : []
  )));
}

export function localEchoHasRemoteReplacement(
  event: TimelineEventData,
  remoteIds: ReadonlySet<string>,
): boolean {
  if (remoteIds.size === 0) return false;
  return timelineEventLookupIds(event).some((id) => remoteIds.has(id));
}

export function timelineHasRemoteReplacementForLocalEcho(
  items: TimelineItemData[],
  event: TimelineEventData,
): boolean {
  return localEchoHasRemoteReplacement(event, remoteEchoReplacementIds(items));
}
