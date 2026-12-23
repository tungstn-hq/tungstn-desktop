import { RoomType, type RoomSummary, type SpaceSummary } from "@/core/types";

export function launchRoom(overrides: Partial<RoomSummary> = {}): RoomSummary {
  return {
    client_id: "a", room_id: "!room:example.org", display_name: "Conversation", avatar_url: null,
    topic: null, permalink: null, room_version: "10", upgrade: { predecessor_room_id: null, successor_room_id: null, successor_reason: null },
    room_type: RoomType.Default, membership: "Joined", is_encrypted: true, is_direct: false,
    invite_sender_id: null, can_invite: true, unread_count: 0, highlight_count: 0,
    last_event_timestamp: 1000, last_event_preview: null, push_rule: "Notify", member_count: 2,
    ...overrides,
  };
}

export function launchSpace(overrides: Partial<SpaceSummary> = {}): SpaceSummary {
  return { client_id: "a", space_id: "!space:example.org", display_name: "Space", membership: "Joined", order: null,
    avatar_url: null, banner_url: null, topic: null, permalink: null, room_version: "10",
    upgrade: { predecessor_room_id: null, successor_room_id: null, successor_reason: null }, ...overrides };
}
