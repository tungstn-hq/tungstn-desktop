import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RoomType,
  type RoomAccessPreview,
  type RoomSummary,
  type SpaceSummary,
} from "@/core/types";

const bridgeMocks = vi.hoisted(() => ({
  getRoom: vi.fn(),
  getRooms: vi.fn(),
  getSpaceRoomFilters: vi.fn(),
  getSpaces: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
  getRoom: bridgeMocks.getRoom,
  getRooms: bridgeMocks.getRooms,
}));

vi.mock("@/core/bridge/spaces", () => ({
  getSpaceRoomFilters: bridgeMocks.getSpaceRoomFilters,
  getSpaces: bridgeMocks.getSpaces,
}));

import { useClientStore } from "@/stores/client-store";
import { useNavigationMemoryStore } from "@/stores/navigation-memory-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { focusJoinedRoomOrSpace, focusLocalRoomOrSpace, hydrateJoinedTarget } from "./composer-join-navigation";

function roomSummary(overrides: Partial<RoomSummary> = {}): RoomSummary {
  return {
    client_id: "client",
    room_id: "!joined:example.org",
    display_name: "Joined room",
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

function spaceSummary(overrides: Partial<SpaceSummary> = {}): SpaceSummary {
  return {
    client_id: "client",
    space_id: "!space:example.org",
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

function roomPreview(overrides: Partial<RoomAccessPreview> = {}): RoomAccessPreview {
  return {
    client_id: "client",
    room_id: "!joined:example.org",
    address: "#joined:example.org",
    display_name: "Joined room",
    avatar_url: null,
    topic: null,
    room_type: RoomType.Default,
    is_direct: false,
    member_count: 2,
    membership: "Left",
    join_rule: "Public",
    join_rule_raw: null,
    allowed_room_ids: [],
    can_join_restricted: false,
    ...overrides,
  };
}

beforeEach(() => {
  useClientStore.setState({ activeClientId: "client" });
  useRoomStore.setState({ rooms: [], activeRoomId: "!previous:example.org", isLoading: false });
  useSpaceStore.setState({
    spaces: [],
    roomFilters: [],
    activeSpaceId: null,
    activeSpacePath: [],
    activeMetaSpace: null,
    isLoading: false,
    hasInitialized: false,
  });
  useNavigationMemoryStore.setState({ lastRoomByScope: {} });
  bridgeMocks.getRoom.mockReset();
  bridgeMocks.getRooms.mockReset();
  bridgeMocks.getSpaceRoomFilters.mockReset();
  bridgeMocks.getSpaces.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("joined room navigation & targeted hydration", () => {
  it("uses targeted getRoom instead of full fetchRooms/fetchSpaces and focuses a room in its parent space", async () => {
    const room = roomSummary();
    const space = spaceSummary();
    useSpaceStore.setState({
      spaces: [space],
      roomFilters: [{
        client_id: "client",
        space_id: space.space_id,
        room_ids: [room.room_id],
      }],
    });
    bridgeMocks.getRoom.mockResolvedValue(room);

    await expect(focusJoinedRoomOrSpace(roomPreview(), room.room_id)).resolves.toBe(true);

    expect(bridgeMocks.getRoom).toHaveBeenCalledWith("client", room.room_id);
    expect(bridgeMocks.getRooms).not.toHaveBeenCalled();
    expect(bridgeMocks.getSpaces).not.toHaveBeenCalled();
    expect(useRoomStore.getState().rooms).toContainEqual(room);
    expect(useSpaceStore.getState()).toMatchObject({
      activeSpaceId: space.space_id,
      activeMetaSpace: null,
    });
    expect(useRoomStore.getState().activeRoomId).toBe(room.room_id);
  });

  it("skips all network calls when the joined room is already present in useRoomStore", async () => {
    const room = roomSummary();
    useRoomStore.setState({ rooms: [room] });

    await expect(focusJoinedRoomOrSpace(roomPreview(), room.room_id)).resolves.toBe(true);

    expect(bridgeMocks.getRoom).not.toHaveBeenCalled();
    expect(bridgeMocks.getRooms).not.toHaveBeenCalled();
    expect(bridgeMocks.getSpaces).not.toHaveBeenCalled();
    expect(useSpaceStore.getState()).toMatchObject({
      activeSpaceId: null,
      activeMetaSpace: "otherRooms",
    });
    expect(useRoomStore.getState().activeRoomId).toBe(room.room_id);
  });

  it("focuses a standalone joined room in Other Rooms via targeted getRoom", async () => {
    const room = roomSummary();
    bridgeMocks.getRoom.mockResolvedValue(room);

    await expect(focusJoinedRoomOrSpace(roomPreview(), room.room_id)).resolves.toBe(true);

    expect(bridgeMocks.getRoom).toHaveBeenCalledWith("client", room.room_id);
    expect(useSpaceStore.getState()).toMatchObject({
      activeSpaceId: null,
      activeMetaSpace: "otherRooms",
    });
    expect(useRoomStore.getState().activeRoomId).toBe(room.room_id);
  });

  it("focuses a joined direct room in Home", async () => {
    const room = roomSummary({ is_direct: true });
    bridgeMocks.getRoom.mockResolvedValue(room);
    useSpaceStore.setState({ activeMetaSpace: "otherRooms" });

    await expect(focusJoinedRoomOrSpace(roomPreview({ is_direct: true }), room.room_id)).resolves.toBe(true);

    expect(useSpaceStore.getState()).toMatchObject({
      activeSpaceId: null,
      activeMetaSpace: null,
    });
    expect(useRoomStore.getState().activeRoomId).toBe(room.room_id);
  });

  it("fetches only spaces for a known Space preview and clears the active room", async () => {
    const space = spaceSummary({
      space_id: "!joined-space:example.org",
      display_name: "Joined space",
    });
    bridgeMocks.getSpaces.mockResolvedValue([space]);
    bridgeMocks.getSpaceRoomFilters.mockResolvedValue([]);

    await expect(focusJoinedRoomOrSpace(roomPreview({
      room_id: space.space_id,
      display_name: space.display_name,
      room_type: RoomType.Space,
    }), space.space_id)).resolves.toBe(true);

    expect(bridgeMocks.getRoom).not.toHaveBeenCalled();
    expect(bridgeMocks.getRooms).not.toHaveBeenCalled();
    expect(bridgeMocks.getSpaces).toHaveBeenCalledWith("client");
    expect(useSpaceStore.getState()).toMatchObject({
      activeSpaceId: space.space_id,
      activeSpacePath: [{
        clientId: "client",
        spaceId: space.space_id,
        displayName: space.display_name,
      }],
      activeMetaSpace: null,
    });
    expect(useRoomStore.getState().activeRoomId).toBeNull();
  });

  it("waits subscribed to store updates until a delayed space lands instead of navigating prematurely", async () => {
    const space = spaceSummary({
      space_id: "!delayed-space:example.org",
      display_name: "Delayed Space",
    });
    bridgeMocks.getRoom.mockResolvedValue(null);
    bridgeMocks.getSpaces.mockResolvedValue([]);
    bridgeMocks.getSpaceRoomFilters.mockResolvedValue([]);
    const onWaitingForSync = vi.fn();

    const hydrationPromise = hydrateJoinedTarget({
      clientId: "client",
      joinedRoomId: space.space_id,
      preview: null,
      onWaitingForSync,
      waitTimeoutMs: 5_000,
    });

    await vi.waitFor(() => {
      expect(onWaitingForSync).toHaveBeenCalledWith(space.space_id);
    });

    // Deliver space via live store upsert (e.g. SpaceListEntryUpdated)
    useSpaceStore.getState().upsertSpace(space);

    await expect(hydrationPromise).resolves.toEqual({
      kind: "space",
      clientId: "client",
      spaceId: space.space_id,
      displayName: "Delayed Space",
      avatarUrl: null,
    });
  });

  it("cancels store wait cleanly when AbortSignal aborts", async () => {
    bridgeMocks.getRoom.mockResolvedValue(null);
    bridgeMocks.getSpaces.mockResolvedValue([]);
    bridgeMocks.getSpaceRoomFilters.mockResolvedValue([]);
    const controller = new AbortController();
    const onWaitingForSync = vi.fn();

    const hydrationPromise = hydrateJoinedTarget({
      clientId: "client",
      joinedRoomId: "!missing:example.org",
      signal: controller.signal,
      onWaitingForSync,
      waitTimeoutMs: 12_000,
    });

    await vi.waitFor(() => {
      expect(onWaitingForSync).toHaveBeenCalledWith("!missing:example.org");
    });

    controller.abort();
    await expect(hydrationPromise).resolves.toEqual({ kind: "cancelled" });
  });

  it("focuses an already-joined room locally in 0ms with zero bridge calls", () => {
    const room = roomSummary({ room_id: "!already:example.org", display_name: "Already Joined" });
    useRoomStore.setState({ rooms: [room] });

    focusLocalRoomOrSpace("client", roomPreview({
      room_id: room.room_id,
      display_name: room.display_name,
      membership: "Joined",
    }));

    expect(bridgeMocks.getRoom).not.toHaveBeenCalled();
    expect(bridgeMocks.getRooms).not.toHaveBeenCalled();
    expect(bridgeMocks.getSpaces).not.toHaveBeenCalled();
    expect(useRoomStore.getState().activeRoomId).toBe(room.room_id);
  });
});
