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

function unjoinedAction(room: SpaceBranchRoom): SpaceContentsAction {
  switch (room.join_rule) {
    case "Public":
    case "Restricted":
    case "Custom":
      return "join";
    case "Knock":
    case "KnockRestricted":
      return "knock";
    case "Invite":
    case "Private":
    case "Unknown":
      return "unavailable";
  }
}

export function spaceContentsAction(
  room: SpaceBranchRoom,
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
      return unjoinedAction(room);
    case "Banned":
      return "unavailable";
  }
}

export function spaceBranchRoomAddress(room: SpaceBranchRoom): string {
  if (room.via.length === 0) return room.room_id;
  const query = room.via
    .map((server) => `via=${encodeURIComponent(server)}`)
    .join("&");
  return `${room.room_id}?${query}`;
}
