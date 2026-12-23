import { beforeEach, describe, expect, it, vi } from "vitest";
import { RoomType, type RoomSummary, type SpaceSummary } from "@/core/types";

const bridgeMocks = vi.hoisted(() => ({
  getRooms: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
  getRooms: () => bridgeMocks.getRooms(),
}));

import { useNavigationStore } from "@/features/navigation/navigation-store";
import { useRoomStore } from "./room-store";
import { useNavigationMemoryStore } from "./navigation-memory-store";
import { useSpaceStore } from "./space-store";

function baseRoom(overrides: Partial<RoomSummary> = {}): RoomSummary {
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

function baseSpace(overrides: Partial<SpaceSummary> = {}): SpaceSummary {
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

beforeEach(() => {
  useRoomStore.setState({ rooms: [], activeRoomId: null, isLoading: false });
  useNavigationMemoryStore.setState({ lastRoomByScope: {} });
  useSpaceStore.setState({ spaces: [], activeSpaceId: null, activeMetaSpace: null, isLoading: false, hasInitialized: false });
  bridgeMocks.getRooms.mockReset();
});

describe("room store", () => {
  it("updates rooms after a successful populated fetch", async () => {
    const room = baseRoom();
    bridgeMocks.getRooms.mockResolvedValue([room]);
    await useRoomStore.getState().fetchRooms("client");
    expect(useRoomStore.getState().rooms).toEqual([room]);
  });

  it("clears isLoading after a successful fetch", async () => {
    bridgeMocks.getRooms.mockResolvedValue([]);
    await useRoomStore.getState().fetchRooms();
    expect(useRoomStore.getState().isLoading).toBe(false);
  });

  it("clears isLoading after a failed fetch", async () => {
    bridgeMocks.getRooms.mockRejectedValue(new Error("network error"));
    await useRoomStore.getState().fetchRooms();
    expect(useRoomStore.getState().isLoading).toBe(false);
  });

  it("upserts a new room without fetching", () => {
    const room = baseRoom();

    useRoomStore.getState().upsertRoom(room);

    expect(useRoomStore.getState().rooms).toEqual([room]);
    expect(bridgeMocks.getRooms).not.toHaveBeenCalled();
  });

  it("replaces an existing room for the same client and room id", () => {
    const original = baseRoom({ display_name: "Original" });
    const updated = baseRoom({ display_name: "Updated", unread_count: 5 });

    useRoomStore.getState().upsertRoom(original);
    useRoomStore.getState().upsertRoom(updated);

    expect(useRoomStore.getState().rooms).toEqual([updated]);
  });

  it("removes a room and clears active selection", () => {
    const room = baseRoom();
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });

    useRoomStore.getState().removeRoom(room.client_id, room.room_id);

    expect(useRoomStore.getState().rooms).toEqual([]);
    expect(useRoomStore.getState().activeRoomId).toBeNull();
  });

  it("preserves the active room during transient room-list entry removals", () => {
    const room = baseRoom();
    useNavigationMemoryStore.getState().rememberRoom(
      { kind: "otherRooms", clientId: room.client_id },
      room.room_id,
    );
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });

    useRoomStore.getState().removeRoom(room.client_id, room.room_id, {
      preserveActive: true,
      forgetNavigationMemory: false,
    });

    expect(useRoomStore.getState().rooms).toEqual([room]);
    expect(useRoomStore.getState().activeRoomId).toBe(room.room_id);
    expect(useNavigationMemoryStore.getState().lastRoomByScope).toEqual({
      "client:other-rooms": room.room_id,
    });
  });

  it("removes inactive transient room-list entries without clearing navigation memory", () => {
    const room = baseRoom();
    const activeRoom = baseRoom({ room_id: "!active:example.com", display_name: "Active" });
    useNavigationMemoryStore.getState().rememberRoom(
      { kind: "otherRooms", clientId: room.client_id },
      room.room_id,
    );
    useRoomStore.setState({ rooms: [room, activeRoom], activeRoomId: activeRoom.room_id });

    useRoomStore.getState().removeRoom(room.client_id, room.room_id, {
      preserveActive: true,
      forgetNavigationMemory: false,
    });

    expect(useRoomStore.getState().rooms).toEqual([activeRoom]);
    expect(useRoomStore.getState().activeRoomId).toBe(activeRoom.room_id);
    expect(useNavigationMemoryStore.getState().lastRoomByScope).toEqual({
      "client:other-rooms": room.room_id,
    });
  });

  it("remembers the selected room for the current navigation scope", () => {
    const room = baseRoom();
    const space = baseSpace();
    useRoomStore.setState({ rooms: [room] });
  useSpaceStore.setState({
    spaces: [space],
    roomFilters: [{
      client_id: space.client_id,
      space_id: space.space_id,
      room_ids: [room.room_id],
    }],
    activeSpaceId: space.space_id,
      activeMetaSpace: null,
    });

    useRoomStore.getState().setActiveRoom(room.room_id);

    expect(
      useNavigationMemoryStore.getState().lastRoomByScope[`client:space:${space.space_id}`],
    ).toBe(room.room_id);
  });

  it("forgets removed rooms from navigation memory", () => {
    const room = baseRoom();
    useNavigationMemoryStore.getState().rememberRoom(
      { kind: "otherRooms", clientId: room.client_id },
      room.room_id,
    );
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });

    useRoomStore.getState().removeRoom(room.client_id, room.room_id);

    expect(useNavigationMemoryStore.getState().lastRoomByScope).toEqual({});
  });

  it("records inbox when clearing active room outside any space or Other rooms", () => {
    useSpaceStore.setState({ activeSpaceId: null, activeMetaSpace: null });
    useRoomStore.getState().setActiveRoom(null);

    expect(useNavigationStore.getState().destination).toEqual({ kind: "inbox" });

    useSpaceStore.setState({ activeSpaceId: null, activeMetaSpace: "otherRooms" });
    useRoomStore.getState().setActiveRoom(null);

    expect(useNavigationStore.getState().destination).toEqual({ kind: "otherRooms" });
  });
});
