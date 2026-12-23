import type { RoomSummary, SpaceRoomFilter, SpaceSummary } from "@/core/types";
import { RoomType } from "@/core/types";
import {
  buildRoomUpgradeIndex,
  collectKnownSpaceRoomIds,
  findSpaceFilterForRoom,
  filterCurrentRooms,
  filterCurrentSpaces,
  resolveCurrentId,
  resolveCurrentSpaceId,
  resolveSpaceFilterRoomIds,
} from "@/lib/room-upgrades";

export type NavigationRoomScope =
  | { kind: "home"; clientId: string }
  | { kind: "otherRooms"; clientId: string }
  | { kind: "space"; clientId: string; spaceId: string };

export function navigationRoomScopeKey(scope: NavigationRoomScope): string {
  switch (scope.kind) {
    case "home":
      return `${scope.clientId}:home`;
    case "otherRooms":
      return `${scope.clientId}:other-rooms`;
    case "space":
      return `${scope.clientId}:space:${scope.spaceId}`;
  }
}

export function currentNavigationRoomScope(
  clientId: string | null,
  activeSpaceId: string | null,
  activeMetaSpace: "otherRooms" | null,
): NavigationRoomScope | null {
  if (!clientId) return null;
  if (activeSpaceId) return { kind: "space", clientId, spaceId: activeSpaceId };
  if (activeMetaSpace === "otherRooms") return { kind: "otherRooms", clientId };
  return { kind: "home", clientId };
}

function isVisibleNonDirectRoom(room: RoomSummary): boolean {
  return !room.is_direct && (room.room_type === RoomType.Default || room.room_type === RoomType.VoipRoom);
}

function isHomeRoom(room: RoomSummary): boolean {
  return room.is_direct && room.room_type === RoomType.Default;
}

export function isRoomInNavigationScope(
  scope: NavigationRoomScope,
  roomId: string,
  rooms: RoomSummary[],
  spaces: SpaceSummary[],
  roomFilters: SpaceRoomFilter[],
): boolean {
  const roomUpgradeIndex = buildRoomUpgradeIndex(rooms);
  const currentRoomId = resolveCurrentId(roomId, roomUpgradeIndex);
  const currentRooms = filterCurrentRooms(rooms);
  const room = currentRooms.find(
    (entry) => entry.client_id === scope.clientId && entry.room_id === currentRoomId,
  );
  if (!room) return false;

  if (scope.kind === "home") {
    return isHomeRoom(room);
  }

  const currentSpaces = filterCurrentSpaces(spaces).filter(
    (space) => space.client_id === scope.clientId,
  );

  if (scope.kind === "otherRooms") {
    const knownSpaceRoomIds = collectKnownSpaceRoomIds(
      roomFilters.filter((filter) => filter.client_id === scope.clientId),
      roomUpgradeIndex,
    );
    return isVisibleNonDirectRoom(room) && !knownSpaceRoomIds.has(currentRoomId);
  }

  const currentSpaceId = resolveCurrentSpaceId(scope.spaceId, currentSpaces);
  const space = currentSpaces.find((entry) => entry.space_id === currentSpaceId);
  if (!space) return false;

  const filteredRoomIds = resolveSpaceFilterRoomIds(
    roomFilters,
    scope.clientId,
    space.space_id,
    roomUpgradeIndex,
  );
  return isVisibleNonDirectRoom(room) && filteredRoomIds.includes(currentRoomId);
}

export function resolveRememberedRoomForNavigationScope(
  scope: NavigationRoomScope,
  rememberedRoomId: string | null | undefined,
  rooms: RoomSummary[],
  spaces: SpaceSummary[],
  roomFilters: SpaceRoomFilter[],
): string | null {
  if (!rememberedRoomId) return null;
  const currentRoomId = resolveCurrentId(rememberedRoomId, buildRoomUpgradeIndex(rooms));
  return isRoomInNavigationScope(scope, currentRoomId, rooms, spaces, roomFilters)
    ? currentRoomId
    : null;
}

export function resolveNavigationScopeForRoom(
  clientId: string,
  roomId: string,
  rooms: RoomSummary[],
  spaces: SpaceSummary[],
  activeSpaceId: string | null,
  activeMetaSpace: "otherRooms" | null,
  roomFilters: SpaceRoomFilter[],
): NavigationRoomScope | null {
  const activeScope = currentNavigationRoomScope(clientId, activeSpaceId, activeMetaSpace);
  if (activeScope && isRoomInNavigationScope(activeScope, roomId, rooms, spaces, roomFilters)) {
    return activeScope;
  }

  const roomUpgradeIndex = buildRoomUpgradeIndex(rooms);
  const currentRoomId = resolveCurrentId(roomId, roomUpgradeIndex);
  const room = filterCurrentRooms(rooms).find(
    (entry) => entry.client_id === clientId && entry.room_id === currentRoomId,
  );
  if (!room) return null;

  if (isHomeRoom(room)) {
    return { kind: "home", clientId };
  }

  const currentSpaces = filterCurrentSpaces(spaces).filter(
    (space) => space.client_id === clientId,
  );
  const parentFilter = findSpaceFilterForRoom(
    roomFilters,
    clientId,
    currentRoomId,
    roomUpgradeIndex,
  );
  const parentSpace = parentFilter
    ? currentSpaces.find((space) => space.space_id === parentFilter.space_id)
    : null;
  if (parentSpace) {
    return {
      kind: "space",
      clientId,
      spaceId: resolveCurrentSpaceId(parentSpace.space_id, currentSpaces),
    };
  }

  if (isVisibleNonDirectRoom(room)) {
    return { kind: "otherRooms", clientId };
  }

  return null;
}
