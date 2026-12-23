import { describe, expect, it, vi } from "vitest";
import type { TimelineDiff, TimelineEventData, TimelineItemData } from "@/core/types";
import { timelineItemId } from "@/features/timeline/model/timeline-normalize";
import { applyTimelineDiffBatch } from "./timeline-state-ops";

function textEvent(params: {
  timelineItemId: string;
  eventOrTransactionId: string;
  body?: string;
  remoteEventId?: string | null;
  transactionId?: string | null;
  isRemote?: boolean;
  status?: TimelineEventData["status"];
  localSendState?: TimelineEventData["local_send_state"];
  reactions?: TimelineEventData["reactions"];
  isEdited?: boolean;
  isRedacted?: boolean;
}): TimelineEventData {
  const remoteEventId = params.remoteEventId ?? (
    params.eventOrTransactionId.startsWith("$local:") ? null : params.eventOrTransactionId
  );
  const transactionId = params.transactionId
    ?? (params.eventOrTransactionId.startsWith("$local:")
      ? params.eventOrTransactionId.slice("$local:".length)
      : null);

  return {
    timeline_item_id: params.timelineItemId,
    event_or_transaction_id: params.eventOrTransactionId,
    remote_event_id: remoteEventId,
    transaction_id: transactionId,
    is_remote: params.isRemote ?? transactionId === null,
    local_send_state: params.localSendState ?? (transactionId ? "Sending" : null),
    sender_id: "@alice:example.com",
    sender_name: "Alice",
    sender_avatar_url: null,
    timestamp: 1,
    content: params.isRedacted
      ? { type: "Redacted" }
      : { type: "Text", body: params.body ?? "hello", formatted_body: null, format: null },
    status: params.status ?? (transactionId ? "Sending" : "Synced"),
    is_edited: params.isEdited ?? false,
    reactions: params.reactions ?? [],
    reply_to_event_id: null,
    reply_details: null,
    is_redacted: params.isRedacted ?? false,
    mentioned_user_ids: [],
    room_mention: false,
    raw_json: null,
  };
}

type EventTimelineItem = Extract<TimelineItemData, { type: "Event" }>;

function eventItem(event: TimelineEventData): EventTimelineItem {
  return { type: "Event", event };
}

function apply(items: TimelineItemData[], diffs: TimelineDiff[]): TimelineItemData[] {
  return applyTimelineDiffBatch({
    roomId: "!room:example.com",
    diffs,
    items,
    previousItemsById: new Map(items.map((item) => [timelineItemId(item), item])),
    previousEventsById: new Map(items.flatMap((item) => (
      item.type === "Event" ? [[item.event.timeline_item_id, item.event] as const] : []
    ))),
    prependChunkSize: 200,
    clearQueuedPrepends: vi.fn(),
    queuePrepend: vi.fn(),
  });
}

describe("applyTimelineDiffBatch", () => {
  it("keeps a single row through Sending -> Sent -> remote echo replacement", () => {
    const sending = textEvent({
      timelineItemId: "sdk-local",
      eventOrTransactionId: "$local:txn-1",
      transactionId: "txn-1",
      isRemote: false,
      status: "Sending",
      localSendState: "Sending",
    });

    const sent = textEvent({
      timelineItemId: "sdk-local",
      eventOrTransactionId: "$event-1",
      remoteEventId: "$event-1",
      transactionId: "txn-1",
      isRemote: false,
      status: "Sent",
      localSendState: { Sent: { event_id: "$event-1" } },
    });

    const remote = textEvent({
      timelineItemId: "sdk-remote",
      eventOrTransactionId: "$event-1",
      remoteEventId: "$event-1",
      transactionId: null,
      isRemote: true,
      status: "Synced",
    });

    const afterSent = apply([eventItem(sending)], [
      { op: "Set", index: 0, value: eventItem(sent) },
    ]);

    expect(afterSent).toHaveLength(1);
    expect(timelineItemId(afterSent[0]!)).toBe("sdk-local");
    expect(afterSent[0]?.type === "Event" ? afterSent[0].event.status : null).toBe("Sent");

    const afterRemote = apply(afterSent, [
      { op: "Set", index: 0, value: eventItem(remote) },
    ]);

    expect(afterRemote).toHaveLength(1);
    expect(timelineItemId(afterRemote[0]!)).toBe("sdk-remote");
    expect(afterRemote[0]?.type === "Event" ? afterRemote[0].event.remote_event_id : null).toBe("$event-1");
  });

  it("drops sent local echoes when an SDK reset also contains their remote echoes", () => {
    const pending = textEvent({
      timelineItemId: "sdk-pending",
      eventOrTransactionId: "$local:txn-pending",
      transactionId: "txn-pending",
      remoteEventId: null,
      isRemote: false,
    });
    const sentLocal = textEvent({
      timelineItemId: "sdk-local",
      eventOrTransactionId: "$event-1",
      remoteEventId: "$event-1",
      transactionId: "txn-1",
      isRemote: false,
      status: "Sent",
      localSendState: { Sent: { event_id: "$event-1" } },
    });
    const remote = textEvent({
      timelineItemId: "sdk-remote",
      eventOrTransactionId: "$event-1",
      remoteEventId: "$event-1",
      transactionId: null,
      isRemote: true,
    });

    const next = apply([], [
      { op: "Reset", values: [eventItem(pending), eventItem(sentLocal), eventItem(remote)] },
    ]);

    expect(next.map(timelineItemId)).toEqual(["sdk-pending", "sdk-remote"]);
  });

  it("drops local echoes from resets using the remote transaction id", () => {
    const local = textEvent({
      timelineItemId: "sdk-local",
      eventOrTransactionId: "$local:txn-1",
      transactionId: "txn-1",
      remoteEventId: null,
      isRemote: false,
    });
    const remote = textEvent({
      timelineItemId: "sdk-remote",
      eventOrTransactionId: "$event-1",
      remoteEventId: "$event-1",
      transactionId: null,
      isRemote: true,
    });
    remote.raw_json = { unsigned: { transaction_id: "txn-1" } };

    const next = apply([], [
      { op: "Reset", values: [eventItem(local), eventItem(remote)] },
    ]);

    expect(next.map(timelineItemId)).toEqual(["sdk-remote"]);
  });

  it("applies reactions, edits, and redactions from SDK timeline Set diffs", () => {
    const initial = eventItem(textEvent({
      timelineItemId: "sdk-event",
      eventOrTransactionId: "$event-1",
      body: "hello",
    }));
    const withReaction = eventItem(textEvent({
      timelineItemId: "sdk-event",
      eventOrTransactionId: "$event-1",
      body: "hello",
      reactions: [{
        key: "👍",
        count: 1,
        senders: ["@alice:example.com"],
        includes_self: true,
      }],
    }));
    const edited = eventItem(textEvent({
      timelineItemId: "sdk-event",
      eventOrTransactionId: "$event-1",
      body: "edited",
      reactions: withReaction.event.reactions,
      isEdited: true,
    }));
    const redacted = eventItem(textEvent({
      timelineItemId: "sdk-event",
      eventOrTransactionId: "$event-1",
      isRedacted: true,
      isEdited: true,
    }));

    const next = apply([initial], [
      { op: "Set", index: 0, value: withReaction },
      { op: "Set", index: 0, value: edited },
      { op: "Set", index: 0, value: redacted },
    ]);

    expect(next).toHaveLength(1);
    expect(next[0]?.type).toBe("Event");
    if (next[0]?.type !== "Event") throw new Error("expected event item");
    expect(next[0].event.timeline_item_id).toBe("sdk-event");
    expect(next[0].event.content.type).toBe("Redacted");
    expect(next[0].event.is_redacted).toBe(true);
  });
});
