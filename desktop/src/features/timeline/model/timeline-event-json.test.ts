import { describe, expect, it } from "vitest";
import type { TimelineEventData } from "@/core/types";
import {
  formatTimelineEventJsonForClipboard,
  getTimelineEventJsonCopySource,
} from "./timeline-event-json";

function eventWithRawJson(raw_json: TimelineEventData["raw_json"]): TimelineEventData {
  return {
    timeline_item_id: "timeline:$event",
    event_or_transaction_id: "$event",
    remote_event_id: "$event",
    transaction_id: null,
    is_remote: true,
    local_send_state: null,
    sender_id: "@alice:example.com",
    sender_name: "Alice",
    sender_avatar_url: null,
    timestamp: 1_700_000_000_000,
    content: {
      type: "Text",
      body: "Hello",
      formatted_body: null,
      format: null,
    },
    status: "Synced",
    is_edited: false,
    reactions: [],
    reply_to_event_id: null,
    reply_details: null,
    is_redacted: false,
    mentioned_user_ids: [],
    room_mention: false,
    raw_json,
  };
}

describe("timeline event JSON copy formatting", () => {
  it("prefers the raw Matrix event JSON when available", () => {
    const rawJson = {
      type: "m.room.message",
      content: { msgtype: "m.text", body: "Hello" },
    };
    const event = eventWithRawJson(rawJson);

    expect(getTimelineEventJsonCopySource(event)).toBe(rawJson);
    expect(formatTimelineEventJsonForClipboard(event)).toBe(JSON.stringify(rawJson, null, 2));
  });

  it("falls back to the projected timeline event when raw JSON is missing", () => {
    const event = eventWithRawJson(null);

    expect(getTimelineEventJsonCopySource(event)).toBe(event);
    expect(formatTimelineEventJsonForClipboard(event)).toBe(JSON.stringify(event, null, 2));
  });
});
