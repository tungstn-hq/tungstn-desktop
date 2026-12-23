import type {
  MemberInfo,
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
