import { describe, expect, it } from "vitest";
import type { TimelineEventData, TimelineItemData } from "@/core/types";
import type { TimelineWindowRow } from "@/features/timeline/state/timeline-window-controller";
import { createSkeletonRange } from "./skeleton-item";
import { buildMessageListBaseItems } from "./message-list";

function event(id: string, contentType: "Text" | "State" | "Redacted" = "Text"): TimelineEventData {
  return {
    timeline_item_id: id,
    event_or_transaction_id: id,
    remote_event_id: id,
    transaction_id: null,
    is_remote: true,
    local_send_state: null,
    sender_id: "@user:example.com",
    sender_name: "User",
    sender_avatar_url: null,
    timestamp: 1,
    content: contentType === "Text"
      ? { type: "Text", body: id, formatted_body: null, format: null }
      : contentType === "State"
        ? { type: "State", state_type: "m.room.topic", description: "topic" }
        : { type: "Redacted" },
    status: "Synced",
    is_edited: false,
    reactions: [],
    reply_to_event_id: null,
    reply_details: null,
    is_redacted: contentType === "Redacted",
    mentioned_user_ids: [],
    room_mention: false,
    raw_json: null,
  } as TimelineEventData;
}

function item(id: string, contentType?: "Text" | "State" | "Redacted"): TimelineItemData {
  return { type: "Event", event: event(id, contentType) };
}

describe("buildMessageListBaseItems", () => {
  it("uses active window rows when provided", () => {
    const fullItems = [item("$1"), item("$2"), item("$3")];
    const windowRows: TimelineWindowRow[] = [
      { kind: "item", key: "$2", item: fullItems[1]! },
      { kind: "item", key: "$3", item: fullItems[2]! },
    ];

    const rows = buildMessageListBaseItems({
      items: fullItems,
      windowRows,
      showSkeletons: false,
      showStateEvents: false,
    });

    expect(rows.map((row) => row.kind === "event" ? row.event.event_or_transaction_id : row.kind))
      .toEqual(["$2", "$3"]);
  });

  it("keeps skeleton ranges in the active window row stream", () => {
    const range = createSkeletonRange({
      id: "before-range",
      direction: "before",
      reason: "scrollbar-drag",
      rowCount: 2,
    });
    const rows = buildMessageListBaseItems({
      items: [],
      windowRows: [{ kind: "skeleton-range", range }],
      showSkeletons: false,
      showStateEvents: false,
    });

    expect(rows).toEqual([{ kind: "skeleton-range", range }]);
  });

  it("filters hidden state events but keeps redacted event tiles after the handoff", () => {
    const rows = buildMessageListBaseItems({
      items: [],
      windowRows: [
        { kind: "item", key: "$state", item: item("$state", "State") },
        { kind: "item", key: "$redacted", item: item("$redacted", "Redacted") },
        { kind: "item", key: "$message", item: item("$message") },
      ],
      showSkeletons: false,
      showStateEvents: false,
    });

    expect(rows.map((row) => row.kind === "event" ? row.event.event_or_transaction_id : row.kind))
      .toEqual(["$redacted", "$message"]);
  });
});
