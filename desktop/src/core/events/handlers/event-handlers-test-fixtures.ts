import {
  RoomType,
  type RoomSummary,
  type SpaceSummary,
  type TimelineEventData,
} from "@/core/types";

export function textEvent(
  eventId: string,
  senderId: string,
  timestamp: number,
): TimelineEventData {
  const transactionId = eventId.startsWith("$local:")
    ? eventId.slice("$local:".length)
    : null;

  return {
    timeline_item_id: eventId,
    event_or_transaction_id: eventId,
    remote_event_id: transactionId ? null : eventId,
    transaction_id: transactionId,
    is_remote: transactionId === null,
    local_send_state: transactionId ? "Sending" : null,
    sender_id: senderId,
    sender_name: senderId,
    sender_avatar_url: null,
    timestamp,
    content: {
      type: "Text",
      body: "hello",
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
    raw_json: null,
  };
}

export function baseRoom(overrides: Partial<RoomSummary> = {}): RoomSummary {
  return {
    client_id: "client",
    room_id: "!room:example.com",
    display_name: "Room",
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
    last_event_timestamp: null,
    last_event_preview: null,
    push_rule: "Notify",
    member_count: 2,
    ...overrides,
  };
}

export function baseSpace(overrides: Partial<SpaceSummary> = {}): SpaceSummary {
  return {
    client_id: "client",
    space_id: "!space:example.com",
    display_name: "Space",
    order: null,
    avatar_url: null,
    banner_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade: {
      predecessor_room_id: null,
      successor_room_id: null,
      successor_reason: null,
    },
    membership: "Joined",
    ...overrides,
  };
}
