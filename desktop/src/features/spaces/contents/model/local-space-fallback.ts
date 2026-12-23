import type {
  RoomSummary,
  SpaceBranchRoom,
  SpaceRailGroup,
  SpaceRoomFilter,
  SpaceSummary,
} from "@/core/types";
import { RoomType } from "@/core/types";
import {
  buildRoomUpgradeIndex,
  buildSpaceUpgradeIndex,
  isSupersededId,
  resolveCurrentId,
  resolveSpaceFilterRoomIds,
  type UpgradeIndex,
} from "@/lib/room-upgrades";
import { appendSpacePath, spacePathKey } from "./space-navigation-path";
import type { VisibleSpaceRoomRow } from "./visible-space-rows";

export interface BuildLocalJoinedSpaceRowsOptions {
  clientId: string;
  spaceId: string;
  rooms: readonly RoomSummary[];
  spaces: readonly SpaceSummary[];
  roomFilters: SpaceRoomFilter[];
  railGroups?: readonly SpaceRailGroup[];
  roomUpgradeIndex?: UpgradeIndex;
}

function fallbackRowFromBranchRoom(
  parentSpaceId: string,
  room: SpaceBranchRoom,
): VisibleSpaceRoomRow {
  const path = appendSpacePath([parentSpaceId], room.room_id);
  return {
    kind: "room",
    key: spacePathKey(path),
    room,
    parentSpaceId,
    path,
    level: 1,
    expanded: false,
    expandable: false,
    repeatedAncestor: false,
    depthLimited: false,
  };
}

function spaceSummaryToBranchRoom(space: SpaceSummary): SpaceBranchRoom {
  return {
    room_id: space.space_id,
    canonical_alias: null,
    name: space.display_name,
    display_name: space.display_name,
    topic: space.topic,
    avatar_url: space.avatar_url,
    room_type: RoomType.Space,
    num_joined_members: 0,
    join_rule: "Unknown",
    allowed_room_ids: [],
    world_readable: null,
    guest_can_join: false,
    is_direct: false,
    children_count: 0,
    membership: "Joined",
    via: [],
    suggested: false,
  };
}

function roomSummaryToBranchRoom(room: RoomSummary): SpaceBranchRoom {
  return {
    room_id: room.room_id,
    canonical_alias: null,
    name: room.display_name,
    display_name: room.display_name,
    topic: room.topic,
    avatar_url: room.avatar_url,
    room_type: room.room_type,
    num_joined_members: room.member_count,
    join_rule: "Unknown",
    allowed_room_ids: [],
    world_readable: null,
    guest_can_join: false,
    is_direct: room.is_direct,
    children_count: 0,
    membership: "Joined",
    via: [],
    suggested: false,
  };
}

function compareFallbackRows(
  left: VisibleSpaceRoomRow,
  right: VisibleSpaceRoomRow,
): number {
  const byName = left.room.display_name.localeCompare(
    right.room.display_name,
    undefined,
    { sensitivity: "base" },
  );
  if (byName !== 0) return byName;
  return left.room.room_id.localeCompare(right.room.room_id);
}

/**
 * Project locally synced joined rooms and subspaces for a space so the
 * overview can render immediately before the remote `/hierarchy` response
 * arrives (or while `/hierarchy` is temporarily unreachable).
 */
export function buildLocalJoinedSpaceRows({
  clientId,
  spaceId,
  rooms,
  spaces,
  roomFilters,
  railGroups,
  roomUpgradeIndex,
}: BuildLocalJoinedSpaceRowsOptions): VisibleSpaceRoomRow[] {
  const resolvedRoomUpgradeIndex =
    roomUpgradeIndex ?? buildRoomUpgradeIndex([...rooms]);
  const spaceUpgradeIndex = buildSpaceUpgradeIndex([...spaces]);

  const joinedSpacesById = new Map<string, SpaceSummary>();
  for (const space of spaces) {
    if (
      space.client_id !== clientId
      || space.membership !== "Joined"
      || isSupersededId(space.space_id, spaceUpgradeIndex)
    ) {
      continue;
    }
    joinedSpacesById.set(space.space_id, space);
  }

  const joinedRoomsById = new Map<string, RoomSummary>();
  for (const room of rooms) {
    if (
      room.client_id !== clientId
      || room.membership !== "Joined"
      || isSupersededId(room.room_id, resolvedRoomUpgradeIndex)
    ) {
      continue;
    }
    joinedRoomsById.set(room.room_id, room);
  }

  const resolvedActiveSpaceId = resolveCurrentId(spaceId, spaceUpgradeIndex);
  const seen = new Set<string>([spaceId, resolvedActiveSpaceId]);
  const rows: VisibleSpaceRoomRow[] = [];

  const activeGroup = railGroups?.find(
    (group) =>
      group.parent.client_id === clientId
      && resolveCurrentId(group.parent.space_id, spaceUpgradeIndex)
        === resolvedActiveSpaceId,
  );
  const filterIds = resolveSpaceFilterRoomIds(
    roomFilters,
    clientId,
    spaceId,
    resolvedRoomUpgradeIndex,
  );

  // SpaceService::build_space_filters populates direct children only for
  // level-0 root spaces, but flattens the entire recursive subtree for level-1
  // subspaces. Check both railGroups and roomFilters (synchronously available
  // before railGroups resolves on mount): when a non-root subspace's filter
  // contains another joined space, we cannot separate direct children from
  // grandchildren locally, so wait for /hierarchy (max_depth=1).
  const listedAsChildInAnotherFilter = roomFilters.some(
    (entry) =>
      entry.client_id === clientId
      && resolveCurrentId(entry.space_id, spaceUpgradeIndex)
        !== resolvedActiveSpaceId
      && entry.room_ids.some(
        (id) =>
          resolveCurrentId(id, spaceUpgradeIndex) === resolvedActiveSpaceId,
      ),
  );
  const isNonRootSpace =
    listedAsChildInAnotherFilter
    || Boolean(railGroups && railGroups.length > 0 && !activeGroup);
  const hasNestedSubspaceInFilter = filterIds.some((rawId) => {
    const resolved = resolveCurrentId(rawId, spaceUpgradeIndex);
    return resolved !== resolvedActiveSpaceId && joinedSpacesById.has(resolved);
  });
  if (isNonRootSpace && hasNestedSubspaceInFilter) {
    return [];
  }

  if (activeGroup) {
    for (const child of activeGroup.children) {
      const resolvedId = resolveCurrentId(child.space_id, spaceUpgradeIndex);
      if (seen.has(resolvedId)) continue;
      let joinedSpace: SpaceSummary | null =
        joinedSpacesById.get(resolvedId) ?? null;
      if (
        !joinedSpace
        && child.client_id === clientId
        && child.membership === "Joined"
        && !isSupersededId(child.space_id, spaceUpgradeIndex)
      ) {
        joinedSpace = child;
      }
      if (!joinedSpace || seen.has(joinedSpace.space_id)) continue;
      seen.add(joinedSpace.space_id);
      rows.push(
        fallbackRowFromBranchRoom(
          spaceId,
          spaceSummaryToBranchRoom(joinedSpace),
        ),
      );
    }
  }

  for (const rawId of filterIds) {
    const resolvedSpaceId = resolveCurrentId(rawId, spaceUpgradeIndex);
    const joinedSpace = joinedSpacesById.get(resolvedSpaceId);
    if (joinedSpace) {
      if (!seen.has(joinedSpace.space_id)) {
        seen.add(joinedSpace.space_id);
        rows.push(
          fallbackRowFromBranchRoom(
            spaceId,
            spaceSummaryToBranchRoom(joinedSpace),
          ),
        );
      }
      continue;
    }

    const joinedRoom = joinedRoomsById.get(rawId);
    if (joinedRoom && !seen.has(joinedRoom.room_id)) {
      seen.add(joinedRoom.room_id);
      rows.push(
        fallbackRowFromBranchRoom(
          spaceId,
          roomSummaryToBranchRoom(joinedRoom),
        ),
      );
    }
  }

  rows.sort(compareFallbackRows);
  return rows;
}
