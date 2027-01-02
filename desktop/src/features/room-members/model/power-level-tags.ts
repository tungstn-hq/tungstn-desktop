import type { TFunction } from "i18next";
import {
  MemberRole,
  type MemberInfo,
  type PowerLevelTag,
  type PowerLevelTagIcon,
  type PowerLevelTagSource,
  type RoomPowerLevelState,
  type RoomPowerLevelTags,
} from "@/core/types";

export const ADMIN_POWER_LEVEL = 100;
export const MODERATOR_POWER_LEVEL = 50;

export type BuiltInTagIcon = "crown" | "gavel" | "user";

export interface BuiltInTagLabels {
  creator: string;
  administrator: string;
  moderator: string;
  member: string;
  fallbackLevel: (level: number) => string;
}

export interface TagContext {
  source: PowerLevelTagSource;
  tags: readonly PowerLevelTag[];
  usersDefault: number;
  labels: BuiltInTagLabels;
}

export interface ResolvedTag {
  key: string;
  level: number | null;
  name: string;
  color: string | null;
  icon: PowerLevelTagIcon | null;
  builtInIcon: BuiltInTagIcon | null;
  isCreator: boolean;
  isFallback: boolean;
}

export interface UserTagLookup {
  get(userId: string): ResolvedTag | undefined;
}

export const EMPTY_USER_TAG_LOOKUP: UserTagLookup = {
  get: () => undefined,
};

export interface TagActor {
  userId?: string;
  level: number | null;
  isCreator: boolean;
}

export interface MemberTagGroup {
  tag: ResolvedTag;
  members: MemberInfo[];
}

export interface UntaggedLevelSummary {
  level: number;
  memberCount: number;
}

export function defaultTagLabels(t: TFunction): BuiltInTagLabels {
  return {
    creator: t("roomSettings.members.roles.creator", { defaultValue: "Creator" }),
    administrator: t("roomSettings.members.roles.administrator", { defaultValue: "Administrator" }),
    moderator: t("roomSettings.members.roles.moderator", { defaultValue: "Moderator" }),
    member: t("roomSettings.members.roles.member", { defaultValue: "Member" }),
    fallbackLevel: (level: number) =>
      t("roomSettings.members.roles.level", { defaultValue: "Level {{level}}", level }),
  };
}

export function createTagContext(params: {
  tags?: RoomPowerLevelTags | null;
  powerLevels?: RoomPowerLevelState | null;
  labels: BuiltInTagLabels;
}): TagContext {
  const sortedTags = [...(params.tags?.tags ?? [])].sort((a, b) => b.level - a.level);
  return {
    source: params.tags?.source ?? "None",
    tags: sortedTags,
    usersDefault: params.powerLevels?.defaults.users_default ?? 0,
    labels: params.labels,
  };
}

export function builtInIconForLevel(level: number): BuiltInTagIcon {
  if (level >= ADMIN_POWER_LEVEL) return "crown";
  if (level >= MODERATOR_POWER_LEVEL) return "gavel";
  return "user";
}

export function roleForBuiltInIcon(icon: BuiltInTagIcon | null): MemberRole {
  if (icon === "crown") return MemberRole.Administrator;
  if (icon === "gavel") return MemberRole.Moderator;
  return MemberRole.Member;
}

export function roleForPowerLevel(level: number): MemberRole {
  if (level >= ADMIN_POWER_LEVEL) return MemberRole.Administrator;
  if (level >= MODERATOR_POWER_LEVEL) return MemberRole.Moderator;
  return MemberRole.Member;
}

function builtInTier(
  level: number,
  usersDefault: number,
  labels: BuiltInTagLabels,
): ResolvedTag | null {
  if (level === usersDefault) {
    return {
      key: `level:${level}`,
      level,
      name: labels.member,
      color: null,
      icon: null,
      builtInIcon: "user",
      isCreator: false,
      isFallback: true,
    };
  }
  if (level === ADMIN_POWER_LEVEL) {
    return {
      key: `level:${level}`,
      level,
      name: labels.administrator,
      color: null,
      icon: null,
      builtInIcon: "crown",
      isCreator: false,
      isFallback: true,
    };
  }
  if (level === MODERATOR_POWER_LEVEL) {
    return {
      key: `level:${level}`,
      level,
      name: labels.moderator,
      color: null,
      icon: null,
      builtInIcon: "gavel",
      isCreator: false,
      isFallback: true,
    };
  }
  return null;
}

function builtInTiersDescending(usersDefault: number, labels: BuiltInTagLabels): ResolvedTag[] {
  const levels = [ADMIN_POWER_LEVEL, MODERATOR_POWER_LEVEL, usersDefault];
  const unique = [...new Set(levels)].sort((a, b) => b - a);
  const tiers: ResolvedTag[] = [];
  for (const level of unique) {
    const tier = builtInTier(level, usersDefault, labels);
    if (tier) tiers.push(tier);
  }
  return tiers;
}

function fallbackLevelTag(level: number, labels: BuiltInTagLabels): ResolvedTag {
  return {
    key: `level:${level}`,
    level,
    name: labels.fallbackLevel(level),
    color: null,
    icon: null,
    builtInIcon: builtInIconForLevel(level),
    isCreator: false,
    isFallback: true,
  };
}

/**
 * Resolve a numeric power level (or v12 creator) to its display tag.
 *
 * Untagged levels inherit the nearest lower tagged tier (matching Cinny's resolver).
 * Levels below every defined tier fall back to built-in role labels or "Level N".
 */
export function resolveTag(
  level: number | null,
  isCreator: boolean,
  ctx: TagContext,
): ResolvedTag {
  if (isCreator || level === null) {
    return {
      key: "creator",
      level: null,
      name: ctx.labels.creator,
      color: null,
      icon: null,
      builtInIcon: "crown",
      isCreator: true,
      isFallback: false,
    };
  }

  if (ctx.tags.length > 0) {
    const sorted = [...ctx.tags].sort((a, b) => b.level - a.level);
    const matched = sorted.find((tag) => tag.level <= level);
    if (matched) {
      return {
        key: `level:${matched.level}`,
        level: matched.level,
        name: matched.name,
        color: matched.color,
        icon: matched.icon,
        builtInIcon: builtInIconForLevel(matched.level),
        isCreator: false,
        isFallback: matched.level !== level,
      };
    }
    return builtInTier(level, ctx.usersDefault, ctx.labels)
      ?? fallbackLevelTag(level, ctx.labels);
  }

  const builtIns = builtInTiersDescending(ctx.usersDefault, ctx.labels);
  const inheritedBuiltIn = builtIns.find((tier) => tier.level !== null && tier.level <= level);
  if (inheritedBuiltIn) {
    return inheritedBuiltIn;
  }
  return fallbackLevelTag(level, ctx.labels);
}

/**
 * Resolve one exact numeric level without collapsing it into a lower tier.
 * Used for role pickers and the Role names editor where each numeric level is distinct.
 */
export function resolveExactTag(level: number, ctx: TagContext): ResolvedTag {
  const stored = ctx.tags.find((tag) => tag.level === level);
  if (stored) {
    return {
      key: `level:${stored.level}`,
      level: stored.level,
      name: stored.name,
      color: stored.color,
      icon: stored.icon,
      builtInIcon: builtInIconForLevel(stored.level),
      isCreator: false,
      isFallback: false,
    };
  }
  return builtInTier(level, ctx.usersDefault, ctx.labels)
    ?? fallbackLevelTag(level, ctx.labels);
}

export function memberEffectivePowerLevel(
  member: MemberInfo,
  powerLevels?: RoomPowerLevelState | null,
): { level: number | null; isCreator: boolean } {
  if (member.is_creator || powerLevels?.creator_user_ids.includes(member.user_id)) {
    return { level: null, isCreator: true };
  }
  if (typeof member.power_level === "number" && Number.isFinite(member.power_level)) {
    return { level: member.power_level, isCreator: false };
  }
  if (powerLevels) {
    const explicit = powerLevels.users.find((entry) => entry.user_id === member.user_id);
    return {
      level: explicit?.power_level ?? powerLevels.defaults.users_default,
      isCreator: false,
    };
  }
  if (member.role === MemberRole.Administrator) {
    return { level: ADMIN_POWER_LEVEL, isCreator: false };
  }
  if (member.role === MemberRole.Moderator) {
    return { level: MODERATOR_POWER_LEVEL, isCreator: false };
  }
  return { level: 0, isCreator: false };
}

export function resolveMemberTag(
  member: MemberInfo,
  ctx: TagContext,
  powerLevels?: RoomPowerLevelState | null,
): ResolvedTag {
  const effective = memberEffectivePowerLevel(member, powerLevels);
  return resolveTag(effective.level, effective.isCreator, ctx);
}

/**
 * Create an O(1) user-to-tag lookup backed by `powerLevels` + `ctx` without
 * requiring a full `getRoomMembers` fetch.
 *
 * Resolves 100% of users — including creators, explicit power-level entries,
 * custom tags defined at `level <= users_default` (e.g., level 0), and
 * departed senders. Falls back to `members` only when `powerLevels` is absent.
 */
export function createUserTagLookup(params: {
  ctx: TagContext;
  powerLevels?: RoomPowerLevelState | null;
  members?: readonly MemberInfo[];
}): UserTagLookup {
  const { ctx, powerLevels, members } = params;
  if (powerLevels) {
    const creatorSet = new Set(powerLevels.creator_user_ids);
    const explicitLevelMap = new Map<string, number>();
    for (const entry of powerLevels.users) {
      explicitLevelMap.set(entry.user_id, entry.power_level);
    }
    const creatorTag = resolveTag(null, true, ctx);
    const defaultTag = resolveTag(powerLevels.defaults.users_default, false, ctx);
    const levelCache = new Map<number, ResolvedTag>([
      [powerLevels.defaults.users_default, defaultTag],
    ]);

    return {
      get(userId: string): ResolvedTag {
        if (creatorSet.has(userId)) return creatorTag;
        const explicitLevel = explicitLevelMap.get(userId);
        if (explicitLevel === undefined) return defaultTag;
        const cached = levelCache.get(explicitLevel);
        if (cached) return cached;
        const resolved = resolveTag(explicitLevel, false, ctx);
        levelCache.set(explicitLevel, resolved);
        return resolved;
      },
    };
  }

  if (members && members.length > 0) {
    const map = new Map<string, ResolvedTag>();
    for (const member of members) {
      map.set(member.user_id, resolveMemberTag(member, ctx, null));
    }
    return map;
  }

  return EMPTY_USER_TAG_LOOKUP;
}

function compareMemberNames(left: MemberInfo, right: MemberInfo): number {
  const leftName = (left.display_name ?? left.user_id).toLowerCase();
  const rightName = (right.display_name ?? right.user_id).toLowerCase();
  return leftName.localeCompare(rightName) || left.user_id.localeCompare(right.user_id);
}

export function groupMembersByTag(
  members: readonly MemberInfo[],
  ctx: TagContext,
  powerLevels?: RoomPowerLevelState | null,
): MemberTagGroup[] {
  const groups = new Map<string, MemberTagGroup>();

  for (const member of members) {
    const resolved = resolveMemberTag(member, ctx, powerLevels);
    const existing = groups.get(resolved.key);
    if (existing) {
      existing.members.push(member);
    } else {
      // Normalize section header to the resolved tier itself so order of members never changes it.
      const headerTag = resolved.isCreator
        ? resolved
        : resolveTag(resolved.level, false, ctx);
      groups.set(resolved.key, {
        tag: headerTag,
        members: [member],
      });
    }
  }

  const ordered = [...groups.values()].sort((left, right) => {
    if (left.tag.isCreator !== right.tag.isCreator) {
      return left.tag.isCreator ? -1 : 1;
    }
    return (right.tag.level ?? -Infinity) - (left.tag.level ?? -Infinity);
  });

  for (const group of ordered) {
    group.members.sort(compareMemberNames);
  }

  return ordered;
}

export function assignableTags(
  ctx: TagContext,
  actor: TagActor,
  targetLevel?: number | null,
): ResolvedTag[] {
  const candidateLevels = new Set<number>([
    ADMIN_POWER_LEVEL,
    MODERATOR_POWER_LEVEL,
    ctx.usersDefault,
  ]);
  for (const tag of ctx.tags) {
    candidateLevels.add(tag.level);
  }
  if (typeof targetLevel === "number" && Number.isFinite(targetLevel)) {
    candidateLevels.add(targetLevel);
  }

  const allowedLevels = [...candidateLevels]
    .filter((level) => {
      if (actor.isCreator) return true;
      return actor.level !== null && level <= actor.level;
    })
    .sort((left, right) => right - left);

  return allowedLevels.map((level) => resolveExactTag(level, ctx));
}

export function actorFromPowerLevels(levels: RoomPowerLevelState): {
  userId: string;
  level: number | null;
  isCreator: boolean;
} {
  return {
    userId: levels.current_user_id,
    level: levels.current_user_power_level,
    isCreator: levels.current_user_is_creator,
  };
}

export function canActorManageTarget(
  target: { userId: string; level: number | null; isCreator: boolean },
  actor: { userId: string; level: number | null; isCreator: boolean },
): boolean {
  if (target.userId === actor.userId) return false;
  if (target.isCreator) return false;
  if (actor.isCreator) return true;
  if (actor.level === null || target.level === null) return false;
  return target.level < actor.level;
}

export function untaggedLevelsInUse(
  members: readonly MemberInfo[],
  powerLevels: RoomPowerLevelState | null,
  tags: readonly PowerLevelTag[],
): UntaggedLevelSummary[] {
  const taggedLevels = new Set(tags.map((tag) => tag.level));
  const counts = new Map<number, number>();

  for (const member of members) {
    const effective = memberEffectivePowerLevel(member, powerLevels);
    if (effective.isCreator || effective.level === null) continue;
    if (taggedLevels.has(effective.level)) continue;
    counts.set(effective.level, (counts.get(effective.level) ?? 0) + 1);
  }

  return [...counts.entries()]
    .map(([level, memberCount]) => ({ level, memberCount }))
    .sort((left, right) => right.level - left.level);
}
