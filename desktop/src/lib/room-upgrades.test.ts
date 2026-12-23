import { describe, expect, it } from "vitest";
import { RoomType, type RoomSummary, type SpaceRoomFilter, type SpaceSummary } from "@/core/types";
import {
  buildRoomUpgradeIndex,
  collectKnownSpaceRoomIds,
  filterCurrentRooms,
  filterCurrentSpaces,
  findSpaceFilterForRoom,
  resolveCurrentId,
  resolveCurrentRoomId,
  resolveCurrentSpaceId,
  resolveSpaceFilterRoomIds,
  roomVersionStability,
  shouldRecommendRoomVersionUpgrade,
} from "./room-upgrades";

function room(roomId: string, overrides: Partial<RoomSummary> = {}): RoomSummary {
  return {
    client_id: "client",
    room_id: roomId,
    display_name: roomId,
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

function space(spaceId: string): SpaceSummary {
  return {
    client_id: "client",
    space_id: spaceId,
    display_name: spaceId,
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
  };
}

describe("room upgrade selectors", () => {
  it("filters rooms that have a known successor", () => {
    const oldRoom = room("!old:example.org", {
      upgrade: {
        predecessor_room_id: null,
        successor_room_id: "!new:example.org",
        successor_reason: "Upgraded",
      },
    });
    const newRoom = room("!new:example.org", {
      upgrade: {
        predecessor_room_id: "!old:example.org",
        successor_room_id: null,
        successor_reason: null,
      },
    });

    expect(filterCurrentRooms([oldRoom, newRoom]).map((entry) => entry.room_id)).toEqual([
      "!new:example.org",
    ]);
  });

  it("keeps rooms whose successor is not known locally", () => {
    const oldRoom = room("!old:example.org", {
      upgrade: {
        predecessor_room_id: null,
        successor_room_id: "!unknown:example.org",
        successor_reason: null,
      },
    });

    expect(filterCurrentRooms([oldRoom]).map((entry) => entry.room_id)).toEqual([
      "!old:example.org",
    ]);
  });

  it("resolves known successor chains and stops on loops", () => {
    const rooms = [
      room("!a:example.org", {
        upgrade: { predecessor_room_id: null, successor_room_id: "!b:example.org", successor_reason: null },
      }),
      room("!b:example.org", {
        upgrade: { predecessor_room_id: "!a:example.org", successor_room_id: "!c:example.org", successor_reason: null },
      }),
      room("!c:example.org", {
        upgrade: { predecessor_room_id: "!b:example.org", successor_room_id: null, successor_reason: null },
      }),
    ];

    const index = buildRoomUpgradeIndex(rooms);
    expect(resolveCurrentId("!a:example.org", index)).toBe("!c:example.org");

    const loopIndex = buildRoomUpgradeIndex([
      room("!x:example.org", {
        upgrade: { predecessor_room_id: "!y:example.org", successor_room_id: "!y:example.org", successor_reason: null },
      }),
      room("!y:example.org", {
        upgrade: { predecessor_room_id: "!x:example.org", successor_room_id: "!x:example.org", successor_reason: null },
      }),
    ]);
    expect(resolveCurrentId("!x:example.org", loopIndex)).toBe("!x:example.org");
  });

  it("resolves direct old IDs for rooms and spaces", () => {
    const oldRoom = room("!old-room:example.org", {
      upgrade: { predecessor_room_id: null, successor_room_id: "!new-room:example.org", successor_reason: null },
    });
    const newRoom = room("!new-room:example.org", {
      upgrade: { predecessor_room_id: "!old-room:example.org", successor_room_id: null, successor_reason: null },
    });
    const oldSpace = space("!old-space:example.org");
    oldSpace.upgrade.successor_room_id = "!new-space:example.org";
    const newSpace = space("!new-space:example.org");
    newSpace.upgrade.predecessor_room_id = "!old-space:example.org";

    expect(resolveCurrentRoomId(oldRoom.room_id, [oldRoom, newRoom])).toBe(newRoom.room_id);
    expect(resolveCurrentSpaceId(oldSpace.space_id, [oldSpace, newSpace])).toBe(newSpace.space_id);
    expect(filterCurrentSpaces([oldSpace, newSpace]).map((entry) => entry.space_id)).toEqual([
      newSpace.space_id,
    ]);
  });

  it("resolves SDK UI space-filter room IDs without changing their order", () => {
    const filter: SpaceRoomFilter = {
      client_id: "client",
      space_id: "!space:example.org",
      room_ids: ["!old:example.org", "!new:example.org"],
    };
    const index = buildRoomUpgradeIndex([
      room("!old:example.org", {
        upgrade: { predecessor_room_id: null, successor_room_id: "!new:example.org", successor_reason: null },
      }),
      room("!new:example.org", {
        upgrade: { predecessor_room_id: "!old:example.org", successor_room_id: null, successor_reason: null },
      }),
    ]);

    expect(resolveSpaceFilterRoomIds(
      [filter],
      "client",
      "!space:example.org",
      index,
    )).toEqual(["!new:example.org"]);
    expect(collectKnownSpaceRoomIds([filter], index)).toEqual(
      new Set(["!new:example.org"]),
    );
    expect(findSpaceFilterForRoom(
      [filter],
      "client",
      "!old:example.org",
      index,
    )).toEqual(filter);
  });

  it("only recommends upgrades for unstable versions when the user can upgrade", () => {
    const capability = {
      default_version: "11",
      available: [
        { version: "10", stability: "Stable" as const },
        { version: "org.example.dev", stability: "Unstable" as const },
      ],
    };

    expect(roomVersionStability("10", capability)).toBe("Stable");
    expect(roomVersionStability("org.example.dev", capability)).toBe("Unstable");
    expect(shouldRecommendRoomVersionUpgrade({
      roomVersion: "org.example.dev",
      capability,
      canUpgrade: true,
    })).toBe(true);
    expect(shouldRecommendRoomVersionUpgrade({
      roomVersion: "org.example.dev",
      capability,
      canUpgrade: false,
    })).toBe(false);
  });
});
