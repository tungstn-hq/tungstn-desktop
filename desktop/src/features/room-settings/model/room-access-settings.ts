import type { Permissions, RoomHistoryVisibility, RoomJoinRule } from "@/core/types";

export const defaultRoomAccessPermissions: Permissions = {
  can_send_message: false,
  can_edit_name: false,
  can_edit_avatar: false,
  can_edit_topic: false,
  can_kick: false,
  can_ban: false,
  can_invite: false,
  can_change_roles: false,
  can_enable_e2ee: false,
  can_change_visibility: false,
  can_redact_others: false,
  can_edit_emoticons: false,
  can_edit_children: false,
  can_upgrade_room: false,
  can_join_voice: false,
};

export const unsupportedRoomJoinRules = new Set<RoomJoinRule>([
  "Restricted",
  "KnockRestricted",
  "Custom",
  "Unknown",
]);

export function roomJoinRuleLabel(value: RoomJoinRule): string {
  switch (value) {
    case "Public":
      return "Public";
    case "Invite":
      return "Invite only";
    case "Knock":
      return "Knock";
    case "Private":
      return "Private";
    case "Restricted":
      return "Restricted";
    case "KnockRestricted":
      return "Knock restricted";
    case "Custom":
      return "Custom";
    case "Unknown":
      return "Unknown";
  }
}

export function roomHistoryVisibilityLabel(value: RoomHistoryVisibility): string {
  switch (value) {
    case "WorldReadable":
      return "World readable";
    case "Shared":
      return "Shared";
    case "Invited":
      return "Invited";
    case "Joined":
      return "Joined";
    case "Custom":
      return "Custom";
  }
}

export function canEditRoomJoinRule(value: RoomJoinRule): boolean {
  return !unsupportedRoomJoinRules.has(value);
}

export function canEditRoomHistoryVisibility(value: RoomHistoryVisibility): boolean {
  return value !== "Custom";
}

