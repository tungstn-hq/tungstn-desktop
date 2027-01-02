import { vi } from "vitest";

const bridgeMocks = vi.hoisted(() => ({
  openRoomTimeline: vi.fn(),
  openRoomTimelineAroundEvent: vi.fn(),
  closeRoomTimeline: vi.fn(),
  unsubscribe: vi.fn(),
  touchActiveRoomSubscription: vi.fn(),
  paginateBackward: vi.fn(),
  paginateForward: vi.fn(),
  retryLocalMessage: vi.fn(),
  discardLocalMessage: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
  openRoomTimeline: (
    clientId: string,
    roomId: string,
    anchorEventId?: string,
    options?: { forceRefresh?: boolean },
  ) =>
    options?.forceRefresh
      ? bridgeMocks.openRoomTimeline(clientId, roomId, anchorEventId, options)
      : anchorEventId
      ? bridgeMocks.openRoomTimeline(clientId, roomId, anchorEventId)
      : bridgeMocks.openRoomTimeline(clientId, roomId),
  openRoomTimelineAroundEvent: (clientId: string, roomId: string, eventId: string) =>
    bridgeMocks.openRoomTimelineAroundEvent(clientId, roomId, eventId),
  closeRoomTimeline: (clientId: string, roomId: string) =>
    bridgeMocks.closeRoomTimeline(clientId, roomId),
  unsubscribe: (subscriptionId: string) => bridgeMocks.unsubscribe(subscriptionId),
  touchActiveRoomSubscription: (clientId: string, roomId: string) =>
    bridgeMocks.touchActiveRoomSubscription(clientId, roomId),
  paginateBackward: (clientId: string, roomId: string, options?: unknown) =>
    bridgeMocks.paginateBackward(clientId, roomId, options),
  paginateForward: (clientId: string, roomId: string, options?: unknown) =>
    bridgeMocks.paginateForward(clientId, roomId, options),
  retryLocalMessage: (clientId: string, roomId: string, transactionId: string) =>
    bridgeMocks.retryLocalMessage(clientId, roomId, transactionId),
  discardLocalMessage: (clientId: string, roomId: string, transactionId: string) =>
    bridgeMocks.discardLocalMessage(clientId, roomId, transactionId),
}));

import { RoomType, type RoomSummary, type TimelineEventData, type TimelineItemData } from "@/core/types";
import { useRoomStore } from "@/stores/room-store";
import { type TimelineMode, useTimelineStore } from "./timeline-store";
import { createTimelineWindowState, type TimelineWindowState } from "./timeline-window-controller";

export { bridgeMocks };

export function baseRoom(overrides: Partial<RoomSummary> = {}): RoomSummary {
  return {
    client_id: "client-1",
    room_id: "!room:example.com",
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

export function textEvent(
  eventId: string,
  status: TimelineEventData["status"],
  body = "hello",
): TimelineEventData {
  const transactionId = eventId.startsWith("$local:") ? eventId.slice("$local:".length) : null;
  let localSendState: TimelineEventData["local_send_state"] = null;
  if (transactionId) {
    if (typeof status === "object" && status !== null && "Error" in status) {
      localSendState = { Error: { message: status.Error.message } };
    } else if (status === "Sent") {
      localSendState = { Sent: { event_id: eventId } };
    } else {
      localSendState = "Sending";
    }
  }

  return {
    timeline_item_id: eventId,
    event_or_transaction_id: eventId,
    remote_event_id: transactionId ? null : eventId,
    transaction_id: transactionId,
    is_remote: transactionId === null,
    local_send_state: localSendState,
    sender_id: "@me:example.com",
    sender_name: "@me:example.com",
    sender_avatar_url: null,
    timestamp: 1,
    content: { type: "Text", body, formatted_body: null, format: null },
    status,
    is_edited: false,
    reactions: [],
    reply_to_event_id: null,
    reply_details: null,
    is_redacted: false,
    mentioned_user_ids: [],
    room_mention: false,
  };
}

export function timelineFromEvents(events: TimelineEventData[]) {
  const items = events.map((event) => ({ type: "Event" as const, event }));
  return {
    items,
    events,
    window: createTimelineWindowState({ items, hitStart: false, hitEnd: true }),
    hitStart: false,
    hitEnd: true,
    lifecycle: "ready" as const,
    mode: { kind: "live" as const },
  };
}

export function timelineItemsFromIds(ids: string[]) {
  return ids.map((id) => ({ type: "Event" as const, event: textEvent(id, "Synced", id) }));
}

export function dateDivider(id: string, timestamp = 1): TimelineItemData {
  return { type: "DateDivider", timeline_item_id: id, timestamp };
}

export function timelineStart(id: string): TimelineItemData {
  return { type: "TimelineStart", timeline_item_id: id };
}

export function itemIds(items: TimelineItemData[] | undefined): string[] {
  return (items ?? []).map((item) => (
    item.type === "Event" ? item.event.event_or_transaction_id : item.timeline_item_id
  ));
}

export function timelineWithWindow(params: {
  items: TimelineItemData[];
  window: TimelineWindowState;
  hitStart?: boolean;
  hitEnd?: boolean;
  mode?: TimelineMode;
}) {
  const events = params.items.flatMap((item) => (item.type === "Event" ? [item.event] : []));
  return {
    items: params.items,
    events,
    window: params.window,
    hitStart: params.hitStart ?? params.window.hitStart,
    hitEnd: params.hitEnd ?? params.window.hitEnd,
    lifecycle: "ready" as const,
    mode: params.mode ?? { kind: "live" as const },
  };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function setupTimelineStoreTest(): void {
  bridgeMocks.openRoomTimeline.mockReset();
  bridgeMocks.openRoomTimelineAroundEvent.mockReset();
  bridgeMocks.closeRoomTimeline.mockReset();
  bridgeMocks.closeRoomTimeline.mockResolvedValue(undefined);
  bridgeMocks.unsubscribe.mockReset();
  bridgeMocks.unsubscribe.mockResolvedValue(undefined);
  bridgeMocks.touchActiveRoomSubscription.mockReset();
  bridgeMocks.touchActiveRoomSubscription.mockResolvedValue(undefined);
  bridgeMocks.paginateBackward.mockReset();
  bridgeMocks.paginateForward.mockReset();
  bridgeMocks.retryLocalMessage.mockReset();
  bridgeMocks.discardLocalMessage.mockReset();
  useTimelineStore.getState().clearAll();
  useRoomStore.setState({
    rooms: [baseRoom()],
    activeRoomId: null,
    isLoading: false,
  });
}
