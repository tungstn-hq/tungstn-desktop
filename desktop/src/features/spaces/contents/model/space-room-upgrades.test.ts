import { describe, expect, it } from "vitest";
import { RoomType, type SpaceBranchRoom } from "@/core/types";
import { launchRoom, launchSpace } from "@/test/launch-fixtures";
import {
  buildSpaceUpgradeLookup,
  collectOutdatedDirectChildren,
  filterSupersededSpaceItems,
  getSpaceChildReplacement,
  resolveTerminalSuccessorId,
} from "./space-room-upgrades";
import { spacePathKey } from "./space-navigation-path";
import type { VisibleSpaceItem, VisibleSpaceRoomRow } from "./visible-space-rows";

function makeBranchRoom(
  roomId: string,
  name: string,
  roomType: SpaceBranchRoom["room_type"] = RoomType.Default,
): SpaceBranchRoom {
  return {
    room_id: roomId,
    canonical_alias: null,
    name,
    display_name: name,
    topic: null,
    avatar_url: null,
    room_type: roomType,
    num_joined_members: 3,
    join_rule: "Public",
    allowed_room_ids: [],
    world_readable: false,
    guest_can_join: false,
    is_direct: false,
    children_count: 0,
    membership: "Joined",
    via: [],
    suggested: false,
  };
}

function makeRow(
  parentSpaceId: string,
  roomId: string,
  name: string,
  options?: {
    level?: number;
    path?: string[];
    roomType?: SpaceBranchRoom["room_type"];
  },
): VisibleSpaceRoomRow {
  const path = options?.path ?? [parentSpaceId, roomId];
  return {
    kind: "room",
    key: spacePathKey(path),
    room: makeBranchRoom(roomId, name, options?.roomType),
    parentSpaceId,
    path,
    level: options?.level ?? 1,
    expanded: false,
    expandable: options?.roomType === RoomType.Space,
    repeatedAncestor: false,
    depthLimited: false,
  };
}

describe("space-room-upgrades", () => {
  it("follows multi-hop upgrade chains and ignores other clients", () => {
    const lookup = buildSpaceUpgradeLookup(
      "client-1",
      [
        launchRoom({
          client_id: "client-1",
          room_id: "!v10:example.org",
          display_name: "Voice",
          upgrade: {
            predecessor_room_id: null,
            successor_room_id: "!v11:example.org",
            successor_reason: "Upgrade 1",
          },
        }),
        launchRoom({
          client_id: "client-1",
          room_id: "!v11:example.org",
          display_name: "Voice",
          upgrade: {
            predecessor_room_id: "!v10:example.org",
            successor_room_id: "!v12-room",
            successor_reason: "Upgrade 2",
          },
        }),
        launchRoom({
          client_id: "client-1",
          room_id: "!v12-room",
          display_name: "Voice v12",
          upgrade: {
            predecessor_room_id: "!v11:example.org",
            successor_room_id: null,
            successor_reason: null,
          },
        }),
        launchRoom({
          client_id: "client-2",
          room_id: "!other:example.org",
          upgrade: {
            predecessor_room_id: null,
            successor_room_id: "!other-new:example.org",
            successor_reason: null,
          },
        }),
      ],
      [],
    );

    expect(resolveTerminalSuccessorId("!v10:example.org", lookup)).toBe("!v12-room");
    expect(resolveTerminalSuccessorId("!v11:example.org", lookup)).toBe("!v12-room");
    expect(resolveTerminalSuccessorId("!v12-room", lookup)).toBeNull();
    expect(resolveTerminalSuccessorId("!other:example.org", lookup)).toBeNull();
  });

  it("infers superseded rooms from joined replacement predecessor pointers even after leaving the old room", () => {
    const lookup = buildSpaceUpgradeLookup(
      "client-1",
      [
        launchRoom({
          client_id: "client-1",
          room_id: "!v12-room",
          display_name: "De Stinkhoek",
          membership: "Joined",
          upgrade: {
            predecessor_room_id: "!old-v10:example.org",
            successor_room_id: null,
            successor_reason: null,
          },
        }),
        launchRoom({
          client_id: "client-1",
          room_id: "!invited-spoof:example.org",
          display_name: "Spoof",
          membership: "Invited",
          upgrade: {
            predecessor_room_id: "!legit:example.org",
            successor_room_id: null,
            successor_reason: null,
          },
        }),
      ],
      [],
    );

    const replacement = getSpaceChildReplacement(
      "!old-v10:example.org",
      new Set(["!old-v10:example.org"]),
      lookup,
    );
    expect(replacement).toEqual({
      successorId: "!v12-room",
      successorSummary: {
        kind: "room",
        room: expect.objectContaining({ room_id: "!v12-room" }),
      },
      isJoinedToSuccessor: true,
      successorAlreadyInBranch: false,
      canUpdateLink: true,
    });

    // Unjoined / invited rooms must not hijack predecessor links.
    expect(resolveTerminalSuccessorId("!legit:example.org", lookup)).toBeNull();
  });

  it("hides duplicate superseded rows and their descendants while keeping stale-only rows visible", () => {
    const rootId = "!space:example.org";
    const lookup = buildSpaceUpgradeLookup(
      "client-1",
      [
        launchRoom({
          client_id: "client-1",
          room_id: "!old-dup:example.org",
          upgrade: {
            predecessor_room_id: null,
            successor_room_id: "!new-dup:example.org",
            successor_reason: null,
          },
        }),
        launchRoom({
          client_id: "client-1",
          room_id: "!new-dup:example.org",
        }),
        launchRoom({
          client_id: "client-1",
          room_id: "!old-only:example.org",
          upgrade: {
            predecessor_room_id: null,
            successor_room_id: "!new-unlinked:example.org",
            successor_reason: null,
          },
        }),
      ],
      [
        launchSpace({
          client_id: "client-1",
          space_id: "!old-sub:example.org",
          upgrade: {
            predecessor_room_id: null,
            successor_room_id: "!new-sub:example.org",
            successor_reason: null,
          },
        }),
        launchSpace({
          client_id: "client-1",
          space_id: "!new-sub:example.org",
        }),
      ],
    );

    const items: VisibleSpaceItem[] = [
      makeRow(rootId, "!old-dup:example.org", "Dup Old"),
      makeRow(rootId, "!new-dup:example.org", "Dup New"),
      makeRow(rootId, "!old-only:example.org", "Stale Only"),
      makeRow(rootId, "!old-sub:example.org", "Old Sub", { roomType: RoomType.Space }),
      makeRow("!old-sub:example.org", "!grandchild:example.org", "Grandchild", {
        level: 2,
        path: [rootId, "!old-sub:example.org", "!grandchild:example.org"],
      }),
      makeRow(rootId, "!new-sub:example.org", "New Sub", { roomType: RoomType.Space }),
    ];

    const filtered = filterSupersededSpaceItems(items, lookup);
    expect(
      filtered.map((item) => (item.kind === "room" ? item.room.room_id : item.key)),
    ).toEqual([
      "!new-dup:example.org",
      "!old-only:example.org",
      "!new-sub:example.org",
    ]);

    const outdated = collectOutdatedDirectChildren(items, rootId, lookup);
    expect(outdated.map((entry) => entry.row.room.room_id)).toEqual([
      "!old-dup:example.org",
      "!old-only:example.org",
      "!old-sub:example.org",
    ]);
    expect(outdated[0]?.replacement.canUpdateLink).toBe(true);
    expect(outdated[0]?.replacement.successorAlreadyInBranch).toBe(true);
    expect(outdated[1]?.replacement.canUpdateLink).toBe(false);
    expect(outdated[2]?.replacement.canUpdateLink).toBe(true);
  });
});
