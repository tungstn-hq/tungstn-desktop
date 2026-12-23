import type {
  RoomSummary,
  RoomVersionsCapability,
  SpaceRoomFilter,
  SpaceSummary,
} from "@/core/types";

export interface UpgradeIndex {
  knownIds: Set<string>;
  successorById: Map<string, string>;
  predecessorById: Map<string, string>;
}

interface Upgradeable {
  upgrade?: {
    predecessor_room_id: string | null;
    successor_room_id: string | null;
  };
}

function buildUpgradeIndex<T extends Upgradeable>(
  items: T[],
  idOf: (item: T) => string,
): UpgradeIndex {
  const knownIds = new Set(items.map(idOf));
  const successorById = new Map<string, string>();
  const predecessorById = new Map<string, string>();

  for (const item of items) {
    const id = idOf(item);
    if (item.upgrade?.successor_room_id) {
      successorById.set(id, item.upgrade.successor_room_id);
    }
    if (item.upgrade?.predecessor_room_id) {
      predecessorById.set(id, item.upgrade.predecessor_room_id);
    }
  }

  return { knownIds, successorById, predecessorById };
}

export function buildRoomUpgradeIndex(rooms: RoomSummary[]): UpgradeIndex {
  return buildUpgradeIndex(rooms, (room) => room.room_id);
}

export function buildSpaceUpgradeIndex(spaces: SpaceSummary[]): UpgradeIndex {
  return buildUpgradeIndex(spaces, (space) => space.space_id);
}

export function resolveCurrentId(id: string, index: UpgradeIndex): string {
  let currentId = id;
  const seen = new Set<string>();

  while (!seen.has(currentId)) {
    seen.add(currentId);
    const successorId = index.successorById.get(currentId);
    if (!successorId || !index.knownIds.has(successorId)) {
      return currentId;
    }
    currentId = successorId;
  }

  return id;
}

export function isSupersededId(id: string, index: UpgradeIndex): boolean {
  return resolveCurrentId(id, index) !== id;
}

export function filterCurrentRooms(rooms: RoomSummary[]): RoomSummary[] {
  const index = buildRoomUpgradeIndex(rooms);
  return rooms.filter((room) => !isSupersededId(room.room_id, index));
}

export function filterCurrentSpaces(spaces: SpaceSummary[]): SpaceSummary[] {
  const index = buildSpaceUpgradeIndex(spaces);
  return spaces.filter((space) => !isSupersededId(space.space_id, index));
}

export function resolveCurrentRoomId(roomId: string, rooms: RoomSummary[]): string {
  return resolveCurrentId(roomId, buildRoomUpgradeIndex(rooms));
}

export function resolveCurrentSpaceId(spaceId: string, spaces: SpaceSummary[]): string {
  return resolveCurrentId(spaceId, buildSpaceUpgradeIndex(spaces));
}

export function resolveKnownChildIds(childIds: string[], index: UpgradeIndex): string[] {
  const resolvedIds: string[] = [];
  const seen = new Set<string>();

  for (const childId of childIds) {
    const resolvedId = resolveCurrentId(childId, index);
    if (seen.has(resolvedId)) continue;
    seen.add(resolvedId);
    resolvedIds.push(resolvedId);
  }

  return resolvedIds;
}

export function resolveSpaceFilterRoomIds(
  filters: SpaceRoomFilter[],
  clientId: string,
  spaceId: string,
  roomUpgradeIndex: UpgradeIndex,
): string[] {
  const filter = filters.find(
    (entry) => entry.client_id === clientId && entry.space_id === spaceId,
  );
  return filter ? resolveKnownChildIds(filter.room_ids, roomUpgradeIndex) : [];
}

export function collectKnownSpaceRoomIds(
  filters: SpaceRoomFilter[],
  roomUpgradeIndex: UpgradeIndex,
): Set<string> {
  const roomIds = new Set<string>();

  for (const filter of filters) {
    for (const roomId of resolveKnownChildIds(filter.room_ids, roomUpgradeIndex)) {
      roomIds.add(roomId);
    }
  }

  return roomIds;
}

export function findSpaceFilterForRoom(
  filters: SpaceRoomFilter[],
  clientId: string,
  roomId: string,
  roomUpgradeIndex: UpgradeIndex,
): SpaceRoomFilter | null {
  const currentRoomId = resolveCurrentId(roomId, roomUpgradeIndex);
  return filters.find(
    (filter) =>
      filter.client_id === clientId
      && resolveKnownChildIds(filter.room_ids, roomUpgradeIndex).includes(currentRoomId),
  ) ?? null;
}

export function roomVersionStability(
  roomVersion: string | null | undefined,
  capability: RoomVersionsCapability | null | undefined,
): "Stable" | "Unstable" | "Unknown" {
  if (!roomVersion || !capability) return "Unknown";
  return capability.available.find((entry) => entry.version === roomVersion)?.stability ?? "Unknown";
}

export function shouldRecommendRoomVersionUpgrade({
  roomVersion,
  capability,
  canUpgrade,
}: {
  roomVersion: string | null | undefined;
  capability: RoomVersionsCapability | null | undefined;
  canUpgrade: boolean;
}): boolean {
  return canUpgrade && roomVersionStability(roomVersion, capability) === "Unstable";
}
