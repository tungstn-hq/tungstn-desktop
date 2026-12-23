import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { timelineEventLookupIds } from "@/features/timeline/model/timeline-event-ids";
import {
  localEchoHasRemoteReplacement,
  remoteEchoReplacementIds,
  remoteEchoReplacementLookupIds,
} from "@/features/timeline/model/timeline-local-echo-identity";
import { timelineItemId } from "@/features/timeline/model/timeline-normalize";
import { isLocalEchoMessage, localMessageMatchesTransaction } from "./timeline-local-message-state";

export type PendingLocalMessagesByTransaction = Record<string, TimelineEventData>;
export type PendingLocalMessagesByRoom = Record<string, PendingLocalMessagesByTransaction>;

export function isPendingLocalMessage(event: TimelineEventData): boolean {
  return event.transaction_id !== null
    && event.local_send_state !== null
    && (
      event.local_send_state === "Sending"
      || (
        typeof event.local_send_state === "object"
        && event.local_send_state !== null
        && "Error" in event.local_send_state
      )
    );
}

function itemEvents(items: TimelineItemData[]): TimelineEventData[] {
  return items.flatMap((item) => (item.type === "Event" ? [item.event] : []));
}

export function updatePendingLocalMessagesForItems(
  current: PendingLocalMessagesByTransaction | undefined,
  items: TimelineItemData[],
): PendingLocalMessagesByTransaction {
  const next: PendingLocalMessagesByTransaction = { ...(current ?? {}) };
  const remoteIds = remoteEchoReplacementIds(items);

  for (const [transactionId, event] of Object.entries(next)) {
    if (localEchoHasRemoteReplacement(event, remoteIds)) {
      delete next[transactionId];
    }
  }

  for (const event of itemEvents(items)) {
    const transactionId = event.transaction_id;
    if (!transactionId) continue;

    if (localEchoHasRemoteReplacement(event, remoteIds) || !isPendingLocalMessage(event)) {
      delete next[transactionId];
      continue;
    }

    next[transactionId] = event;
  }

  return next;
}

function localTransactionIds(items: TimelineItemData[]): Set<string> {
  return new Set(itemEvents(items).flatMap((event) => (
    isLocalEchoMessage(event) && event.transaction_id ? [event.transaction_id] : []
  )));
}

export function updatePendingLocalMessagesForLiveDiff(
  current: PendingLocalMessagesByTransaction | undefined,
  previousItems: TimelineItemData[],
  items: TimelineItemData[],
): PendingLocalMessagesByTransaction {
  // `sourceItems` mirrors Rust's projection. Once a transaction disappears from
  // that live source, the detached overlay must not resurrect it.
  const next = updatePendingLocalMessagesForItems(current, items);
  const previousTransactions = localTransactionIds(previousItems);
  const currentTransactions = localTransactionIds(items);

  for (const transactionId of previousTransactions) {
    if (!currentTransactions.has(transactionId)) delete next[transactionId];
  }

  return next;
}

export function setPendingLocalMessagesForRoom(
  pendingLocalMessages: PendingLocalMessagesByRoom,
  timelineKey: string,
  roomPending: PendingLocalMessagesByTransaction,
): PendingLocalMessagesByRoom {
  const { [timelineKey]: _previous, ...rest } = pendingLocalMessages;
  if (Object.keys(roomPending).length === 0) return rest;
  return { ...rest, [timelineKey]: roomPending };
}

export function removePendingLocalMessage(
  pendingLocalMessages: PendingLocalMessagesByRoom,
  timelineKey: string,
  transactionId: string,
): PendingLocalMessagesByRoom {
  const roomPending = pendingLocalMessages[timelineKey];
  if (!roomPending?.[transactionId]) return pendingLocalMessages;

  const { [transactionId]: _removed, ...nextRoomPending } = roomPending;
  return setPendingLocalMessagesForRoom(pendingLocalMessages, timelineKey, nextRoomPending);
}

export function updatePendingLocalMessage(
  pendingLocalMessages: PendingLocalMessagesByRoom,
  timelineKey: string,
  transactionId: string,
  updater: (event: TimelineEventData) => TimelineEventData,
): PendingLocalMessagesByRoom {
  const roomPending = pendingLocalMessages[timelineKey];
  const current = roomPending?.[transactionId];
  if (!current) return pendingLocalMessages;

  return setPendingLocalMessagesForRoom(
    pendingLocalMessages,
    timelineKey,
    { ...roomPending, [transactionId]: updater(current) },
  );
}

function eventMatchesFocusedContext(event: TimelineEventData, eventId: string): boolean {
  if (timelineEventLookupIds(event).includes(eventId)) return true;
  return event.transaction_id !== null && eventId === `$local:${event.transaction_id}`;
}

function existingLookupIdsForItem(item: TimelineItemData): string[] {
  if (item.type !== "Event") return [timelineItemId(item)];

  const ids = item.event.is_remote
    ? remoteEchoReplacementLookupIds(item.event)
    : timelineEventLookupIds(item.event);
  if (item.event.transaction_id) ids.push(`$local:${item.event.transaction_id}`);
  return ids;
}

export function filterFocusedTimelineItems(
  items: TimelineItemData[],
  eventId: string,
): TimelineItemData[] {
  return items.filter((item) => (
    item.type !== "Event"
    || !isPendingLocalMessage(item.event)
    || eventMatchesFocusedContext(item.event, eventId)
  ));
}

export function mergePendingLocalMessagesIntoLiveItems(
  items: TimelineItemData[],
  pending: PendingLocalMessagesByTransaction | undefined,
): TimelineItemData[] {
  if (!pending || Object.keys(pending).length === 0) return items;

  const existingIds = new Set(
    items.flatMap((item) => existingLookupIdsForItem(item)),
  );
  const missing = Object.values(pending)
    .filter((event) => !timelineEventLookupIds(event).some((id) => existingIds.has(id)))
    .sort((a, b) => a.timestamp - b.timestamp)
    .map((event): TimelineItemData => ({ type: "Event", event }));

  return missing.length === 0 ? items : [...items, ...missing];
}

export function localMessageIsVisible(
  items: TimelineItemData[],
  transactionId: string,
): boolean {
  return items.some((item) => (
    item.type === "Event" && localMessageMatchesTransaction(item.event, transactionId)
  ));
}

export function localMessageEventFromTimeline(
  items: TimelineItemData[],
  transactionId: string,
): TimelineEventData | undefined {
  return itemEvents(items).find((event) => (
    isLocalEchoMessage(event) && localMessageMatchesTransaction(event, transactionId)
  ));
}
