import type { TFunction } from "i18next";
import type {
  MemberInfo,
  RoomMembership,
  RoomModerationMember,
  RoomModerationState,
  RoomPowerLevelState,
  RoomPowerLevelUser,
} from "@/core/types";
import {
  actorFromPowerLevels,
  assignableTags,
  canActorManageTarget,
  memberEffectivePowerLevel,
  resolveMemberTag,
  type ResolvedTag,
  type TagContext,
} from "@/features/room-members";

export function normalizeMembership(member: MemberInfo): RoomMembership {
  return member.membership ?? "Joined";
}

export function memberDisplayName(member: {
  display_name: string | null;
  user_id: string;
}): string {
  const trimmed = member.display_name?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : member.user_id;
}

export function memberHomeserver(userId: string): string {
  const colonIndex = userId.indexOf(":");
  if (colonIndex === -1) return "";
  return userId.slice(colonIndex + 1).toLowerCase();
}

export function memberRoleLabel(
  member: MemberInfo,
  ctx: TagContext,
  levels: RoomPowerLevelState | null,
): ResolvedTag {
  return resolveMemberTag(member, ctx, levels);
}

export function memberRoleOptions(
  ctx: TagContext,
  levels: RoomPowerLevelState,
  targetLevel?: number | null,
): ResolvedTag[] {
  return assignableTags(ctx, actorFromPowerLevels(levels), targetLevel);
}

export function canActOnMember(
  member: MemberInfo,
  levels: RoomPowerLevelState,
  explicit: RoomPowerLevelUser | undefined,
): boolean {
  const target = memberEffectivePowerLevel(member, levels);
  const resolvedLevel = target.isCreator
    ? null
    : (explicit?.power_level ?? target.level);
  return canActorManageTarget(
    {
      userId: member.user_id,
      level: resolvedLevel,
      isCreator: target.isCreator,
    },
    actorFromPowerLevels(levels),
  );
}

export function canActorInvite(
  levels: RoomPowerLevelState | null,
  fallback = false,
): boolean {
  if (!levels) return fallback;
  if (levels.current_user_is_creator) return true;
  return levels.current_user_power_level !== null
    && levels.current_user_power_level >= levels.defaults.invite;
}

export function canActorKick(
  levels: RoomPowerLevelState | null,
  fallback = false,
): boolean {
  if (!levels) return fallback;
  if (levels.current_user_is_creator) return true;
  return levels.current_user_power_level !== null
    && levels.current_user_power_level >= levels.defaults.kick;
}

export function canActorBan(
  levels: RoomPowerLevelState | null,
  moderation: RoomModerationState | null,
): boolean {
  if (moderation) return moderation.can_ban_users;
  if (!levels) return false;
  if (levels.current_user_is_creator) return true;
  return levels.current_user_power_level !== null
    && levels.current_user_power_level >= levels.defaults.ban;
}

export function isEqualLevelPromotion(
  levels: RoomPowerLevelState | null,
  nextLevel: number,
): boolean {
  if (!levels) return false;
  if (levels.current_user_is_creator) return false;
  return levels.current_user_power_level !== null
    && nextLevel === levels.current_user_power_level;
}

export function isElevatedMember(
  currentLevel: number,
  levels: RoomPowerLevelState | null,
): boolean {
  const defaultLevel = levels?.defaults.users_default ?? 0;
  return currentLevel > defaultLevel;
}

/**
 * Passing `null` when returning a user to `users_default` removes the redundant
 * explicit entry from `m.room.power_levels.users` per Matrix spec best practice.
 */
export function powerLevelWriteValue(
  nextLevel: number,
  levels: RoomPowerLevelState | null,
): number | null {
  if (levels && nextLevel === levels.defaults.users_default) {
    return null;
  }
  return nextLevel;
}

export function canMuteMember(params: {
  member: MemberInfo;
  levels: RoomPowerLevelState | null;
  moderation: RoomModerationState | null;
  explicit: RoomPowerLevelUser | undefined;
  kind: "room" | "space";
  isMuted: boolean;
}): boolean {
  const { member, levels, moderation, explicit, kind, isMuted } = params;
  // Never offer Mute on Spaces (MSC1772 spaces do not carry room chat timelines).
  if (kind === "space") return false;
  if (!levels || !moderation || !moderation.can_change_power_levels) return false;
  if (isMuted) return false;
  if (!(explicit?.can_edit ?? true)) return false;
  if (!canActOnMember(member, levels, explicit)) return false;

  const effective = memberEffectivePowerLevel(member, levels);
  if (effective.isCreator) return false;
  const current = explicit?.power_level ?? effective.level ?? levels.defaults.users_default;
  // Matrix announcement rooms: if the user's PL is already below message_send_power_level,
  // they already cannot send messages so Mute is redundant.
  if (current < moderation.message_send_power_level) return false;
  return true;
}

export function canUnmuteMember(params: {
  member: MemberInfo;
  levels: RoomPowerLevelState | null;
  moderation: RoomModerationState | null;
  explicit: RoomPowerLevelUser | undefined;
  kind: "room" | "space";
  isMuted: boolean;
}): boolean {
  const { member, levels, moderation, explicit, kind, isMuted } = params;
  if (kind !== "room" || !isMuted) return false;
  if (!levels || !moderation || !moderation.can_change_power_levels) return false;
  if (!(explicit?.can_edit ?? true)) return false;
  if (!canActOnMember(member, levels, explicit)) return false;

  const mutedEntry = moderation.muted_users.find((entry) => entry.user_id === member.user_id);
  if (mutedEntry && !mutedEntry.can_unmute) return false;

  if (levels.defaults.users_default < moderation.message_send_power_level) {
    if (levels.current_user_is_creator) return true;
    return levels.current_user_power_level !== null
      && levels.current_user_power_level >= moderation.message_send_power_level;
  }
  return true;
}

export function isAnnouncementRoom(
  levels: RoomPowerLevelState | null,
  moderation: RoomModerationState | null,
): boolean {
  if (!levels || !moderation) return false;
  return levels.defaults.users_default < moderation.message_send_power_level;
}

export function roleLockReason(
  t: TFunction,
  member: MemberInfo,
  levels: RoomPowerLevelState | null,
  explicit: RoomPowerLevelUser | undefined,
  kind: "room" | "space",
): string | null {
  if (!levels) return null;
  const effective = memberEffectivePowerLevel(member, levels);
  if (effective.isCreator) {
    return kind === "space"
      ? t("roomPeople.roleLocked.spaceCreator", { defaultValue: "Space creator (permanent)" })
      : t("roomPeople.roleLocked.roomCreator", { defaultValue: "Room creator (permanent in room v12)" });
  }
  if (member.user_id === levels.current_user_id) {
    return t("roomPeople.roleLocked.self", { defaultValue: "This is you" });
  }
  const targetLevel = explicit?.power_level ?? effective.level ?? levels.defaults.users_default;
  if (
    !levels.current_user_is_creator
    && levels.current_user_power_level !== null
    && targetLevel >= levels.current_user_power_level
  ) {
    return t("roomPeople.roleLocked.higherOrEqual", {
      defaultValue: "Matches or exceeds your power level",
    });
  }
  if (!levels.can_edit || explicit?.can_edit === false) {
    return t("roomPeople.roleLocked.noPermission", {
      defaultValue: "You don’t have permission to change this role",
    });
  }
  return null;
}

export function bannedMemberSummary(
  t: TFunction,
  member: RoomModerationMember,
): string | null {
  const parts: string[] = [];
  const trimmedReason = member.reason?.trim();
  if (trimmedReason) {
    parts.push(
      t("roomPeople.banned.reason", {
        defaultValue: "Reason: {{reason}}",
        reason: trimmedReason,
      }),
    );
  }
  const actedBy = member.acted_by_display_name?.trim() || member.acted_by?.trim();
  if (actedBy) {
    parts.push(
      t("roomPeople.banned.by", {
        defaultValue: "Banned by {{actor}}",
        actor: actedBy,
      }),
    );
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}
