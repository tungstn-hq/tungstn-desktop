import { describe, expect, it } from "vitest";
import { RoomType, type RoomSummary } from "@/core/types";
import { colorForSpaceEntityId, computeSpaceUnreadCount } from "./space-page";

function makeRoom(overrides: Partial<RoomSummary>): RoomSummary {
  return {
    client_id: "client-1",
    room_id: "!room:example.org",
    display_name: "General",
    avatar_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade: {
      predecessor_room_id: null,
      successor_room_id: null,
      successor_reason: null,
    },
    room_type: RoomType.Default,
    membership: "Joined",
    is_encrypted: false,
    is_direct: false,
    invite_sender_id: null,
    can_invite: true,
    unread_count: 0,
    highlight_count: 0,
    last_event_timestamp: 1,
    last_event_preview: null,
    push_rule: "Notify",
    member_count: 3,
    ...overrides,
  };
}

describe("space page presentation model", () => {
  it("derives a stable color for room and space ids", () => {
    expect(colorForSpaceEntityId("!room:example.org")).toBe(
      colorForSpaceEntityId("!room:example.org"),
    );
    expect(colorForSpaceEntityId("!room:example.org")).toMatch(
      /^#[0-9a-f]{6}$/,
    );
  });

  it("excludes DontNotify rooms and suppresses passive unreads on MentionsOnly rooms including is_marked_unread", () => {
    const rooms = [
      makeRoom({
        room_id: "!muted:example.org",
        push_rule: "DontNotify",
        unread_count: 10,
        highlight_count: 4,
        is_marked_unread: true,
      }),
      makeRoom({
        room_id: "!mentions-passive:example.org",
        push_rule: "MentionsOnly",
        unread_count: 7,
        highlight_count: 0,
        is_marked_unread: false,
      }),
      makeRoom({
        room_id: "!mentions-marked:example.org",
        push_rule: "MentionsOnly",
        unread_count: 8,
        highlight_count: 0,
        is_marked_unread: true,
      }),
      makeRoom({
        room_id: "!mentions-highlighted:example.org",
        push_rule: "MentionsOnly",
        unread_count: 9,
        highlight_count: 2,
        is_marked_unread: true,
      }),
      makeRoom({
        room_id: "!normal:example.org",
        push_rule: "Notify",
        unread_count: 3,
        highlight_count: 1,
      }),
    ];
    const spaceRoomIds = new Set(rooms.map((room) => room.room_id));

    // 0 (muted) + 0 (mentions passive) + 1 (mentions marked unread) + 2 (mentions highlights) + 3 (notify) = 6
    expect(computeSpaceUnreadCount(rooms, "client-1", spaceRoomIds, {})).toBe(6);
  });
});
