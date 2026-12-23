import { describe, expect, it } from "vitest";
import { RoomType, type SpaceRailGroup, type SpaceRoomFilter } from "@/core/types";
import { launchRoom, launchSpace } from "@/test/launch-fixtures";
import { buildLocalJoinedSpaceRows } from "./local-space-fallback";
import { spacePathKey } from "./space-navigation-path";

describe("buildLocalJoinedSpaceRows", () => {
  it("projects joined rooms and subspaces, deduplicates rail and filter entries, and excludes self or non-joined items", () => {
    const clientId = "alice@example.org";
    const activeSpaceId = "!engineering:example.org";
    const activeSpace = launchSpace({
      client_id: clientId,
      space_id: activeSpaceId,
      display_name: "Engineering",
    });
    const platformSubspace = launchSpace({
      client_id: clientId,
      space_id: "!platform:example.org",
      display_name: "Platform",
      topic: "Infra & tooling",
    });
    const designSubspace = launchSpace({
      client_id: clientId,
      space_id: "!design:example.org",
      display_name: "Design",
    });
    const invitedSubspace = launchSpace({
      client_id: clientId,
      space_id: "!invited-space:example.org",
      display_name: "Invited Space",
      membership: "Invited",
    });
    const otherClientSpace = launchSpace({
      client_id: "bob@example.org",
      space_id: "!bob-space:example.org",
      display_name: "Bob Space",
    });

    const generalRoom = launchRoom({
      client_id: clientId,
      room_id: "!general:example.org",
      display_name: "General",
      topic: "Team chat",
      member_count: 18,
    });
    const voiceRoom = launchRoom({
      client_id: clientId,
      room_id: "!lounge:example.org",
      display_name: "Audio Lounge",
      room_type: RoomType.VoipRoom,
      member_count: 6,
    });
    const invitedRoom = launchRoom({
      client_id: clientId,
      room_id: "!invited-room:example.org",
      display_name: "Invited Room",
      membership: "Invited",
    });
    const oldRoom = launchRoom({
      client_id: clientId,
      room_id: "!old-general:example.org",
      display_name: "Old General",
      upgrade: {
        predecessor_room_id: null,
        successor_room_id: "!new-general:example.org",
        successor_reason: "Room upgraded",
      },
    });
    const newRoom = launchRoom({
      client_id: clientId,
      room_id: "!new-general:example.org",
      display_name: "Upgraded Room",
      upgrade: {
        predecessor_room_id: "!old-general:example.org",
        successor_room_id: null,
        successor_reason: null,
      },
    });
    const otherClientRoom = launchRoom({
      client_id: "bob@example.org",
      room_id: "!general:example.org",
      display_name: "Wrong Account",
    });

    const roomFilters: SpaceRoomFilter[] = [
      {
        client_id: clientId,
        space_id: activeSpaceId,
        room_ids: [
          activeSpaceId,
          "!platform:example.org",
          "!general:example.org",
          "!lounge:example.org",
          "!invited-room:example.org",
          "!invited-space:example.org",
          "!old-general:example.org",
          "!bob-space:example.org",
          "!unknown:example.org",
        ],
      },
    ];
    const railGroups: SpaceRailGroup[] = [
      {
        parent: activeSpace,
        children: [platformSubspace, designSubspace, invitedSubspace],
      },
    ];

    const rows = buildLocalJoinedSpaceRows({
      clientId,
      spaceId: activeSpaceId,
      rooms: [generalRoom, voiceRoom, invitedRoom, oldRoom, newRoom, otherClientRoom],
      spaces: [
        activeSpace,
        platformSubspace,
        designSubspace,
        invitedSubspace,
        otherClientSpace,
      ],
      roomFilters,
      railGroups,
    });

    expect(rows.map((row) => row.room.room_id)).toEqual([
      "!lounge:example.org",
      "!design:example.org",
      "!general:example.org",
      "!platform:example.org",
      "!new-general:example.org",
    ]);

    for (const row of rows) {
      expect(row.kind).toBe("room");
      expect(row.level).toBe(1);
      expect(row.expandable).toBe(false);
      expect(row.expanded).toBe(false);
      expect(row.parentSpaceId).toBe(activeSpaceId);
      expect(row.room.membership).toBe("Joined");
      expect(row.path).toEqual([activeSpaceId, row.room.room_id]);
      expect(row.key).toBe(spacePathKey([activeSpaceId, row.room.room_id]));
    }

    const lounge = rows.find((row) => row.room.room_id === "!lounge:example.org")!;
    expect(lounge.room.room_type).toBe(RoomType.VoipRoom);
    expect(lounge.room.num_joined_members).toBe(6);

    const platform = rows.find((row) => row.room.room_id === "!platform:example.org")!;
    expect(platform.room.room_type).toBe(RoomType.Space);
    expect(platform.room.topic).toBe("Infra & tooling");
  });

  it("omits local fallback for a non-leaf subspace whose roomFilters flattens nested subspaces", () => {
    const clientId = "alice@example.org";
    const rootSpace = launchSpace({
      client_id: clientId,
      space_id: "!engineering:example.org",
      display_name: "Engineering",
    });
    const platform = launchSpace({
      client_id: clientId,
      space_id: "!platform:example.org",
      display_name: "Platform",
    });
    const infra = launchSpace({
      client_id: clientId,
      space_id: "!infra:example.org",
      display_name: "Infra",
    });
    const clusters = launchSpace({
      client_id: clientId,
      space_id: "!clusters:example.org",
      display_name: "Clusters",
    });
    const platGen = launchRoom({
      client_id: clientId,
      room_id: "!plat-gen:example.org",
      display_name: "Platform General",
    });
    const k8s = launchRoom({
      client_id: clientId,
      room_id: "!k8s:example.org",
      display_name: "Kubernetes",
    });
    const railGroups: SpaceRailGroup[] = [
      { parent: rootSpace, children: [platform] },
    ];
    const roomFilters: SpaceRoomFilter[] = [
      {
        client_id: clientId,
        space_id: "!engineering:example.org",
        room_ids: ["!platform:example.org"],
      },
      {
        client_id: clientId,
        space_id: "!platform:example.org",
        room_ids: [
          "!plat-gen:example.org",
          "!infra:example.org",
          "!k8s:example.org",
          "!clusters:example.org",
        ],
      },
    ];

    // Non-leaf subspace: returns [] rather than leaking #k8s and Clusters as level-1 rows,
    // both with railGroups loaded and on initial mount before railGroups resolves.
    expect(
      buildLocalJoinedSpaceRows({
        clientId,
        spaceId: "!platform:example.org",
        rooms: [platGen, k8s],
        spaces: [rootSpace, platform, infra, clusters],
        roomFilters,
        railGroups,
      }),
    ).toEqual([]);
    expect(
      buildLocalJoinedSpaceRows({
        clientId,
        spaceId: "!platform:example.org",
        rooms: [platGen, k8s],
        spaces: [rootSpace, platform, infra, clusters],
        roomFilters,
      }),
    ).toEqual([]);

    // Leaf subspace (no nested subspaces in filter): still returns its direct joined rooms.
    const leafRows = buildLocalJoinedSpaceRows({
      clientId,
      spaceId: "!platform:example.org",
      rooms: [platGen],
      spaces: [rootSpace, platform],
      roomFilters: [
        {
          client_id: clientId,
          space_id: "!platform:example.org",
          room_ids: ["!plat-gen:example.org"],
        },
      ],
      railGroups,
    });
    expect(leafRows.map((row) => row.room.room_id)).toEqual(["!plat-gen:example.org"]);
  });

  it("returns an empty array when the space has no local joined entries", () => {
    const rows = buildLocalJoinedSpaceRows({
      clientId: "alice@example.org",
      spaceId: "!empty:example.org",
      rooms: [],
      spaces: [],
      roomFilters: [],
    });
    expect(rows).toEqual([]);
  });
});
