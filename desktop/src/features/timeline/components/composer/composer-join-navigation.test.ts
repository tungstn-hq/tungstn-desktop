import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  RoomType,
  type RoomAccessPreview,
  type RoomSummary,
  type SpaceSummary,
} from "@/core/types";

const bridgeMocks = vi.hoisted(() => ({
  getRooms: vi.fn(),
  getSpaceRoomFilters: vi.fn(),
  getSpaces: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
  getRooms: bridgeMocks.getRooms,
}));

vi.mock("@/core/bridge/spaces", () => ({
  getSpaceRoomFilters: bridgeMocks.getSpaceRoomFilters,
  getSpaces: bridgeMocks.getSpaces,
}));

import { useNavigationMemoryStore } from "@/stores/navigation-memory-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { focusJoinedRoomOrSpace } from "./composer-join-navigation";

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
  bridgeMocks.getRooms.mockReset();
  bridgeMocks.getSpaceRoomFilters.mockReset();
  bridgeMocks.getSpaces.mockReset();
});

describe("joined room navigation", () => {
  it("refreshes projections and focuses a room in its parent space", async () => {
    const room = roomSummary();
    const space = spaceSummary();
    bridgeMocks.getRooms.mockResolvedValue([room]);
    bridgeMocks.getSpaces.mockResolvedValue([space]);
    bridgeMocks.getSpaceRoomFilters.mockResolvedValue([{
      client_id: "client",
      space_id: space.space_id,
      room_ids: [room.room_id],
    }]);

    await focusJoinedRoomOrSpace(roomPreview(), room.room_id);

    expect(bridgeMocks.getRooms).toHaveBeenCalledWith("client");
    expect(bridgeMocks.getSpaces).toHaveBeenCalledWith("client");
    expect(bridgeMocks.getSpaceRoomFilters).toHaveBeenCalledWith("client");
    expect(useSpaceStore.getState()).toMatchObject({
      activeSpaceId: space.space_id,
      activeMetaSpace: null,
    });
    expect(useRoomStore.getState().activeRoomId).toBe(room.room_id);
  });

  it("focuses a standalone joined room in Other Rooms", async () => {
    const room = roomSummary();
    bridgeMocks.getRooms.mockResolvedValue([room]);
    bridgeMocks.getSpaces.mockResolvedValue([]);
    bridgeMocks.getSpaceRoomFilters.mockResolvedValue([]);

    await focusJoinedRoomOrSpace(roomPreview(), room.room_id);

    expect(useSpaceStore.getState()).toMatchObject({
      activeSpaceId: null,
      activeMetaSpace: "otherRooms",
    });
    expect(useRoomStore.getState().activeRoomId).toBe(room.room_id);
  });

  it("focuses a joined direct room in Home", async () => {
    const room = roomSummary({ is_direct: true });
    bridgeMocks.getRooms.mockResolvedValue([room]);
    bridgeMocks.getSpaces.mockResolvedValue([]);
    bridgeMocks.getSpaceRoomFilters.mockResolvedValue([]);
    useSpaceStore.setState({ activeMetaSpace: "otherRooms" });

    await focusJoinedRoomOrSpace(roomPreview({ is_direct: true }), room.room_id);

    expect(useSpaceStore.getState()).toMatchObject({
      activeSpaceId: null,
      activeMetaSpace: null,
    });
    expect(useRoomStore.getState().activeRoomId).toBe(room.room_id);
  });

  it("focuses a joined space and clears the active room", async () => {
    const space = spaceSummary({
      space_id: "!joined-space:example.org",
      display_name: "Joined space",
    });
    bridgeMocks.getRooms.mockResolvedValue([]);
    bridgeMocks.getSpaces.mockResolvedValue([space]);
    bridgeMocks.getSpaceRoomFilters.mockResolvedValue([]);

    await focusJoinedRoomOrSpace(roomPreview({
      room_id: space.space_id,
      display_name: space.display_name,
      room_type: RoomType.Space,
    }), space.space_id);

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
});
