import type {
  Permissions,
  RoomVersionsCapability,
  SpaceHistoryVisibility,
  SpaceJoinRule,
  SpaceSettingsState,
  SpaceSummary,
} from "@/core/types";
import type { SpaceSettingsContext } from "../context/space-settings-context";

export const defaultSpacePermissions: Permissions = {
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

export type SpaceUpgradeDisabledReason =
  | "already-replaced"
  | "already-default"
  | "capability-loading"
  | "settings-loading"
  | "permission-denied";

export function colorForSpaceId(id: string): string {
  let hash = 0;
  for (let index = 0; index < id.length; index += 1) {
    hash = ((hash * 31) + id.charCodeAt(index)) >>> 0;
  }
  const palette = ["#6366f1", "#8b5cf6", "#ec4899", "#f97316", "#22c55e", "#14b8a6", "#3b82f6"];
  return palette[hash % palette.length] ?? palette[0]!;
}

export function joinRuleLabel(value: SpaceJoinRule): string {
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
  }
}

export function historyVisibilityLabel(value: SpaceHistoryVisibility): string {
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

export function recommendedSpaceUpgradeVersion({
  capability,
  settings,
  space,
}: {
  capability: RoomVersionsCapability | null;
  settings: SpaceSettingsState | null;
  space: SpaceSummary;
}): string | null {
  const defaultVersion = capability?.default_version ?? null;
  const roomVersion = settings?.room_version ?? space.room_version;
  if (!defaultVersion || defaultVersion === roomVersion) return null;
  return defaultVersion;
}

export function canUpgradeSpace({
  capability,
  settings,
  space,
}: {
  capability: RoomVersionsCapability | null;
  settings: SpaceSettingsState | null;
  space: SpaceSummary;
}): boolean {
  const successorRoomId = settings?.upgrade.successor_room_id ?? space.upgrade.successor_room_id;

  return Boolean(
    settings?.permissions.can_upgrade_room
      && recommendedSpaceUpgradeVersion({ capability, settings, space })
      && !successorRoomId,
  );
}

export function spaceUpgradeDisabledReason({
  capability,
  settings,
  space,
}: {
  capability: RoomVersionsCapability | null;
  settings: SpaceSettingsState | null;
  space: SpaceSummary;
}): SpaceUpgradeDisabledReason | null {
  const successorRoomId = settings?.upgrade.successor_room_id ?? space.upgrade.successor_room_id;
  if (successorRoomId) {
    return "already-replaced";
  }
  if (!capability) {
    return "capability-loading";
  }
  if (!recommendedSpaceUpgradeVersion({ capability, settings, space })) {
    return "already-default";
  }
  if (!settings) {
    return "settings-loading";
  }
  if (!settings.permissions.can_upgrade_room) {
    return "permission-denied";
  }
  return null;
}

export function isSpaceAccessRequestsVisible(
  context: SpaceSettingsContext,
): boolean {
  if (context.knockRequests?.requests.length) return true;
  const isKnockSpace =
    context.settings?.join_rule === "Knock"
    || context.settings?.join_rule === "KnockRestricted";
  return Boolean(isKnockSpace && context.knockRequestsError);
}
