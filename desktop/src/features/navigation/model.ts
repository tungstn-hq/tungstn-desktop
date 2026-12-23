import type { RoomSummary, SpaceRoomFilter, SpaceSummary } from "@/core/types";
import { buildRoomUpgradeIndex, resolveCurrentId, resolveCurrentSpaceId } from "@/lib/room-upgrades";
import { resolveNavigationScopeForRoom } from "@/lib/navigation-room-memory";

export type NavigationContext = { spaceId: string | null; otherRooms: boolean };
export type Destination =
  | { kind: "inbox" | "messages" | "otherRooms" }
  | { kind: "space"; spaceId: string }
  | { kind: "room"; roomId: string; context: NavigationContext };

export function parseDestination(value: unknown): Destination | null {
  if (!value || typeof value !== "object" || !("kind" in value)) return null;
  if (value.kind === "inbox" || value.kind === "messages" || value.kind === "otherRooms") {
    return { kind: value.kind };
  }
  if (value.kind === "space" && "spaceId" in value && typeof value.spaceId === "string") {
    return { kind: "space", spaceId: value.spaceId };
  }
  if (value.kind !== "room" || !("roomId" in value) || typeof value.roomId !== "string"
    || !("context" in value) || !value.context || typeof value.context !== "object") return null;
  const context = value.context;
  if (!("spaceId" in context) || (context.spaceId !== null && typeof context.spaceId !== "string")
    || !("otherRooms" in context) || typeof context.otherRooms !== "boolean") return null;
  return { kind: "room", roomId: value.roomId, context: { spaceId: context.spaceId, otherRooms: context.otherRooms } };
}

export function resolveDestination(
  clientId: string,
  destination: Destination,
  allRooms: RoomSummary[],
  allSpaces: SpaceSummary[],
  filters: SpaceRoomFilter[],
  exactRoom = false,
): Destination | "pending" | "unavailable" {
  const rooms = allRooms.filter((room) => room.client_id === clientId);
  const spaces = allSpaces.filter((space) => space.client_id === clientId);
  if (destination.kind === "space") {
    const spaceId = resolveCurrentSpaceId(destination.spaceId, spaces);
    const space = spaces.find((entry) => entry.space_id === spaceId);
    if (!space) return "pending";
    return space.membership === "Joined" || space.membership === "Invited" ? { kind: "space", spaceId } : "unavailable";
  }
  if (destination.kind !== "room") return destination;
  const roomId = exactRoom ? destination.roomId : resolveCurrentId(destination.roomId, buildRoomUpgradeIndex(rooms));
  const room = rooms.find((entry) => entry.room_id === roomId);
  if (!room) return "pending";
  if (room.membership !== "Joined" && room.membership !== "Invited") return "unavailable";
  const scope = resolveNavigationScopeForRoom(clientId, roomId, rooms, spaces,
    destination.context.spaceId, destination.context.otherRooms ? "otherRooms" : null, filters);
  return {
    kind: "room", roomId,
    context: { spaceId: scope?.kind === "space" ? scope.spaceId : null, otherRooms: scope?.kind === "otherRooms" },
  };
}
