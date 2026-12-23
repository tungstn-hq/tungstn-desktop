import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { timelineEventLookupIds } from "@/features/timeline/model/timeline-event-ids";

export function isRetryableLocalError(event: TimelineEventData): boolean {
  return event.transaction_id !== null
    && event.local_send_state !== null
    && typeof event.status === "object"
    && event.status !== null
    && "Error" in event.status;
}

export function isLocalEchoMessage(event: TimelineEventData): boolean {
  return event.transaction_id !== null && event.local_send_state !== null;
}

export function isDiscardableLocalMessage(event: TimelineEventData): boolean {
  return isLocalEchoMessage(event)
    && typeof event.local_send_state === "object"
    && event.local_send_state !== null
    && "Error" in event.local_send_state;
}

export function isOutstandingLocalMessage(event: TimelineEventData): boolean {
  return isRetryableLocalError(event);
}

export function localMessageMatchesTransaction(
  event: TimelineEventData,
  transactionId: string,
): boolean {
  if (event.local_send_state === null) return false;
  const localTransactionId = `$local:${transactionId}`;
  return timelineEventLookupIds(event).some((id) => (
    id === transactionId || id === localTransactionId
  ));
}

export function removeLocalMessage(
  items: TimelineItemData[],
  transactionId: string,
): TimelineItemData[] {
  const nextItems = items.filter((item) => (
    item.type !== "Event" || !localMessageMatchesTransaction(item.event, transactionId)
  ));
  return nextItems.length === items.length ? items : nextItems;
}

export function markLocalMessageRetrySending(
  items: TimelineItemData[],
  transactionId: string,
): TimelineItemData[] {
  return items.map((item): TimelineItemData => {
    if (item.type !== "Event" || !localMessageMatchesTransaction(item.event, transactionId)) return item;
    if (item.event.status === "Sending") return item;
    return {
      ...item,
      event: {
        ...item.event,
        status: "Sending",
        local_send_state: "Sending",
      },
    };
  });
}

export function markLocalMessageRetryFailed(
  items: TimelineItemData[],
  transactionId: string,
  message: string,
): TimelineItemData[] {
  return items.map((item): TimelineItemData => (
    item.type === "Event" && localMessageMatchesTransaction(item.event, transactionId)
      ? {
        ...item,
        event: {
          ...item.event,
          status: { Error: { message } },
          local_send_state: { Error: { message } },
        },
      }
      : item
  ));
}
