import type { RoomSummary, SpaceSummary } from "@/core/types";
import type {
  VisibleSpaceItem,
  VisibleSpaceRoomRow,
} from "./visible-space-rows";

export type LocalReplacementSummary =
  | { kind: "room"; room: RoomSummary }
  | { kind: "space"; space: SpaceSummary };

export interface SpaceUpgradeLookup {
  clientId: string;
  directSuccessorById: Map<string, string>;
  localRoomById: Map<string, RoomSummary>;
  localSpaceById: Map<string, SpaceSummary>;
}

export interface SpaceChildReplacementInfo {
  successorId: string;
  successorSummary: LocalReplacementSummary | null;
  isJoinedToSuccessor: boolean;
  successorAlreadyInBranch: boolean;
  canUpdateLink: boolean;
}

export interface OutdatedSpaceChild {
  row: VisibleSpaceRoomRow;
  replacement: SpaceChildReplacementInfo;
}

export function buildSpaceUpgradeLookup(
  clientId: string,
  rooms: readonly RoomSummary[],
  spaces: readonly SpaceSummary[],
): SpaceUpgradeLookup {
  const directSuccessorById = new Map<string, string>();
  const localRoomById = new Map<string, RoomSummary>();
  const localSpaceById = new Map<string, SpaceSummary>();

  for (const room of rooms) {
    if (room.client_id !== clientId) continue;
    localRoomById.set(room.room_id, room);
    if (room.upgrade.successor_room_id) {
      directSuccessorById.set(room.room_id, room.upgrade.successor_room_id);
    }
  }

  for (const space of spaces) {
    if (space.client_id !== clientId) continue;
    localSpaceById.set(space.space_id, space);
    if (space.upgrade.successor_room_id) {
      directSuccessorById.set(space.space_id, space.upgrade.successor_room_id);
    }
  }

  // Fallback for users who left the superseded room/space after joining its
  // replacement: only trust predecessor pointers on rooms/spaces we joined.
  for (const room of localRoomById.values()) {
    if (
      room.membership === "Joined"
      && room.upgrade.predecessor_room_id
      && !directSuccessorById.has(room.upgrade.predecessor_room_id)
    ) {
      directSuccessorById.set(room.upgrade.predecessor_room_id, room.room_id);
    }
  }

  for (const space of localSpaceById.values()) {
    if (
      space.membership === "Joined"
      && space.upgrade.predecessor_room_id
      && !directSuccessorById.has(space.upgrade.predecessor_room_id)
    ) {
      directSuccessorById.set(space.upgrade.predecessor_room_id, space.space_id);
    }
  }

  return {
    clientId,
    directSuccessorById,
    localRoomById,
    localSpaceById,
  };
}

export function resolveTerminalSuccessorId(
  roomId: string,
  lookup: SpaceUpgradeLookup,
): string | null {
  if (!lookup.directSuccessorById.has(roomId)) {
    return null;
  }

  let currentId = roomId;
  const seen = new Set<string>([roomId]);

  while (true) {
    const nextId = lookup.directSuccessorById.get(currentId);
    if (!nextId || seen.has(nextId)) {
      break;
    }
    seen.add(nextId);
    currentId = nextId;
  }

  return currentId === roomId ? null : currentId;
}

export function localReplacementSummary(
  roomId: string,
  lookup: SpaceUpgradeLookup,
): LocalReplacementSummary | null {
  const space = lookup.localSpaceById.get(roomId);
  if (space) {
    return { kind: "space", space };
  }
  const room = lookup.localRoomById.get(roomId);
  if (room) {
    return { kind: "room", room };
  }
  return null;
}

export function getSpaceChildReplacement(
  roomId: string,
  siblingRoomIds: ReadonlySet<string>,
  lookup: SpaceUpgradeLookup | null | undefined,
): SpaceChildReplacementInfo | null {
  if (!lookup) {
    return null;
  }

  const successorId = resolveTerminalSuccessorId(roomId, lookup);
  if (!successorId) {
    return null;
  }

  const successorSummary = localReplacementSummary(successorId, lookup);
  let isJoinedToSuccessor = false;
  if (successorSummary?.kind === "space") {
    isJoinedToSuccessor = successorSummary.space.membership === "Joined";
  } else if (successorSummary?.kind === "room") {
    isJoinedToSuccessor = successorSummary.room.membership === "Joined";
  }
  const successorAlreadyInBranch = siblingRoomIds.has(successorId);

  return {
    successorId,
    successorSummary,
    isJoinedToSuccessor,
    successorAlreadyInBranch,
    canUpdateLink: successorAlreadyInBranch || isJoinedToSuccessor,
  };
}

export function groupSiblingRoomIds(
  items: readonly VisibleSpaceItem[],
): Map<string, Set<string>> {
  const byParent = new Map<string, Set<string>>();
  for (const item of items) {
    if (item.kind !== "room") continue;
    let siblings = byParent.get(item.parentSpaceId);
    if (!siblings) {
      siblings = new Set<string>();
      byParent.set(item.parentSpaceId, siblings);
    }
    siblings.add(item.room.room_id);
  }
  return byParent;
}

function pathHasPrefix(
  path: readonly string[],
  prefix: readonly string[],
): boolean {
  if (path.length < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (path[index] !== prefix[index]) return false;
  }
  return true;
}

/**
 * Hide superseded child rows whose replacement is already present in the same
 * parent branch (along with any expanded descendants of a hidden subspace).
 */
export function filterSupersededSpaceItems(
  items: readonly VisibleSpaceItem[],
  lookup: SpaceUpgradeLookup | null | undefined,
  siblingsByParent?: ReadonlyMap<string, ReadonlySet<string>>,
): readonly VisibleSpaceItem[] {
  if (!lookup || lookup.directSuccessorById.size === 0) {
    return items;
  }

  const siblings = siblingsByParent ?? groupSiblingRoomIds(items);
  const hiddenPrefixes: Array<readonly string[]> = [];
  const visible: VisibleSpaceItem[] = [];

  for (const item of items) {
    const itemPath = item.kind === "room" ? item.path : item.parentPath;
    if (hiddenPrefixes.some((prefix) => pathHasPrefix(itemPath, prefix))) {
      continue;
    }

    if (item.kind === "room") {
      const parentSiblings = siblings.get(item.parentSpaceId) ?? new Set<string>();
      const replacement = getSpaceChildReplacement(
        item.room.room_id,
        parentSiblings,
        lookup,
      );
      if (replacement?.successorAlreadyInBranch) {
        hiddenPrefixes.push(item.path);
        continue;
      }
    }

    visible.push(item);
  }

  return visible;
}

export function collectOutdatedDirectChildren(
  items: readonly VisibleSpaceItem[],
  rootSpaceId: string,
  lookup: SpaceUpgradeLookup | null | undefined,
  siblingsByParent?: ReadonlyMap<string, ReadonlySet<string>>,
): OutdatedSpaceChild[] {
  if (!lookup || lookup.directSuccessorById.size === 0) {
    return [];
  }

  const siblings = siblingsByParent ?? groupSiblingRoomIds(items);
  const rootSiblings = siblings.get(rootSpaceId) ?? new Set<string>();
  const outdated: OutdatedSpaceChild[] = [];

  for (const item of items) {
    if (
      item.kind !== "room"
      || item.level !== 1
      || item.parentSpaceId !== rootSpaceId
    ) {
      continue;
    }

    const replacement = getSpaceChildReplacement(
      item.room.room_id,
      rootSiblings,
      lookup,
    );
    if (replacement) {
      outdated.push({ row: item, replacement });
    }
  }

  return outdated;
}
