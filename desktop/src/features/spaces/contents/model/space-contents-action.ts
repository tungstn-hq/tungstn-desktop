import type { SpaceBranchRoom } from "@/core/types";
import { RoomType } from "@/core/types";

export type SpaceContentsAction =
  | "openRoom"
  | "openSpace"
  | "join"
  | "knock"
  | "invite"
  | "pending"
  | "unavailable";

export type SpaceContentsAccessStatus =
  | "requested"
  | "banned"
  | "inviteOnly"
  | "private"
  | "restricted"
  | "limited";

export function spaceMembershipLabel(
  membership: SpaceBranchRoom["membership"],
): string {
  switch (membership) {
    case "Joined":
      return "Joined";
    case "Invited":
      return "Invited";
    case "Knocked":
      return "Requested";
    case "Left":
      return "Not joined";
    case "Banned":
      return "Banned";
    case "Unknown":
      return "Unknown";
  }
}

function isAllowedByJoinedRoom(
  room: SpaceBranchRoom,
  joinedRoomIds?: ReadonlySet<string>,
): boolean {
  if (room.allowed_room_ids.length === 0 || joinedRoomIds === undefined) {
    return false;
  }
  return room.allowed_room_ids.some((id) => joinedRoomIds.has(id));
}

function unjoinedAction(
  room: SpaceBranchRoom,
  joinedRoomIds?: ReadonlySet<string>,
): SpaceContentsAction {
  switch (room.join_rule) {
    case "Public":
    case "Custom":
      return "join";
    case "Restricted":
      if (room.allowed_room_ids.length > 0 && joinedRoomIds !== undefined) {
        return isAllowedByJoinedRoom(room, joinedRoomIds)
          ? "join"
          : "unavailable";
      }
      return "join";
    case "Knock":
      return "knock";
    case "KnockRestricted":
      return isAllowedByJoinedRoom(room, joinedRoomIds) ? "join" : "knock";
    case "Invite":
    case "Private":
    case "Unknown":
      return "unavailable";
  }
}

export function spaceContentsAction(
  room: SpaceBranchRoom,
  joinedRoomIds?: ReadonlySet<string>,
): SpaceContentsAction {
  switch (room.membership) {
    case "Joined":
      return room.room_type === RoomType.Space ? "openSpace" : "openRoom";
    case "Invited":
      return "invite";
    case "Knocked":
      return "pending";
    case "Left":
    case "Unknown":
      return unjoinedAction(room, joinedRoomIds);
    case "Banned":
      return "unavailable";
  }
}

export function spaceContentsAccessStatus(
  room: SpaceBranchRoom,
  joinedRoomIds?: ReadonlySet<string>,
): SpaceContentsAccessStatus | null {
  const action = spaceContentsAction(room, joinedRoomIds);
  if (action !== "pending" && action !== "unavailable") {
    return null;
  }
  if (room.membership === "Knocked") {
    return "requested";
  }
  if (room.membership === "Banned") {
    return "banned";
  }
  switch (room.join_rule) {
    case "Invite":
      return "inviteOnly";
    case "Private":
      return "private";
    case "Restricted":
      return "restricted";
    case "Public":
    case "Knock":
    case "KnockRestricted":
    case "Custom":
    case "Unknown":
      return "limited";
  }
}

export function spaceBranchRoomAddress(room: SpaceBranchRoom): string {
  if (room.via.length === 0) return room.room_id;
  const query = room.via
    .map((server) => `via=${encodeURIComponent(server)}`)
    .join("&");
  return `${room.room_id}?${query}`;
}
