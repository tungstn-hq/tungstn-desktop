import type { RoomSummary } from "@/core/types";
import { useRoomStore } from "@/stores/room-store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetCallLifecycleForTests,
  isDirectTwoMemberRoom,
  markRoomRecentlyLeft,
  wasRoomRecentlyLeft,
} from "./call-lifecycle";

const roomBridgeMocks = vi.hoisted(() => ({
  getRoom: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
  getRoom: roomBridgeMocks.getRoom,
}));

function roomSummary(overrides: Partial<RoomSummary> = {}): RoomSummary {
  return {
    client_id: "client-1",
    room_id: "!voice:example.org",
    display_name: "Alice",
    avatar_url: null,
    topic: null,
    permalink: null,
    room_version: null,
    upgrade: {
      predecessor_room_id: null,
      successor_room_id: null,
      successor_reason: null,
    },
    room_type: "Default",
    membership: "Joined",
    is_encrypted: true,
    is_direct: true,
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

describe("voice call lifecycle helpers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    roomBridgeMocks.getRoom.mockResolvedValue(null);
    useRoomStore.setState({ rooms: [] });
  });

  afterEach(() => {
    __resetCallLifecycleForTests();
    vi.useRealTimers();
    useRoomStore.setState({ rooms: [] });
  });

  it("tracks recently-left rooms only for the grace window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    markRoomRecentlyLeft("!voice:example.org");

    expect(wasRoomRecentlyLeft("!voice:example.org")).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(wasRoomRecentlyLeft("!voice:example.org")).toBe(false);
  });

  it("detects direct two-member rooms from room store state", async () => {
    useRoomStore.setState({
      rooms: [roomSummary()],
    });

    await expect(
      isDirectTwoMemberRoom("client-1", "!voice:example.org"),
    ).resolves.toBe(true);
    expect(roomBridgeMocks.getRoom).not.toHaveBeenCalled();
  });

  it("falls back to the room bridge when the room is not in store state", async () => {
    roomBridgeMocks.getRoom.mockResolvedValue(roomSummary());

    await expect(
      isDirectTwoMemberRoom("client-1", "!voice:example.org"),
    ).resolves.toBe(true);
    expect(roomBridgeMocks.getRoom).toHaveBeenCalledWith(
      "client-1",
      "!voice:example.org",
    );
  });

  it("rejects non-direct or non-two-member rooms", async () => {
    useRoomStore.setState({
      rooms: [
        roomSummary({
          is_direct: false,
          member_count: 12,
        }),
      ],
    });

    await expect(
      isDirectTwoMemberRoom("client-1", "!voice:example.org"),
    ).resolves.toBe(false);
  });
});
