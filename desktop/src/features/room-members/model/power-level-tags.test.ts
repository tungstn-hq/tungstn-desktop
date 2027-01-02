import { describe, expect, it } from "vitest";
import {
  MemberPresence,
  MemberRole,
  type MemberInfo,
  type PowerLevelTag,
  type RoomPowerLevelState,
} from "@/core/types";
import {
  assignableTags,
  canActorManageTarget,
  createUserTagLookup,
  groupMembersByTag,
  resolveMemberTag,
  resolveTag,
  untaggedLevelsInUse,
  type BuiltInTagLabels,
  type TagContext,
} from "./power-level-tags";

const labels: BuiltInTagLabels = {
  creator: "Creator",
  administrator: "Administrator",
  moderator: "Moderator",
  member: "Member",
  fallbackLevel: (level: number) => `Level ${level}`,
};

function makeContext(overrides: Partial<TagContext> = {}): TagContext {
  return {
    source: "None",
    tags: [],
    usersDefault: 0,
    labels,
    ...overrides,
  };
}

function makeMember(overrides: Partial<MemberInfo> = {}): MemberInfo {
  return {
    user_id: "@user:example.org",
    display_name: "User",
    avatar_url: null,
    role: MemberRole.Member,
    presence: MemberPresence.Unknown,
    power_level: 0,
    is_creator: false,
    ...overrides,
  };
}

describe("power-level tag resolver", () => {
  const cinnyTags: PowerLevelTag[] = [
    {
      level: 100,
      name: "Admin",
      color: "#e5484d",
      icon: {
        kind: "image",
        mxc: "mxc://example.org/admin",
        width: 152,
        height: 152,
        mimetype: "image/webp",
      },
    },
    { level: 50, name: "Mod", color: "#30a46c", icon: null },
    { level: 25, name: "Helper", color: null, icon: { kind: "emoji", value: "🛠️" } },
  ];

  const mscTags: PowerLevelTag[] = [
    { level: 50, name: "Guide", color: "#3b82f6", icon: null },
    { level: 0, name: "Citizen", color: null, icon: null },
  ];

  it.each([
    {
      caseName: "no tag event uses built-in Administrator",
      ctx: makeContext(),
      level: 100,
      isCreator: false,
      expected: { key: "level:100", level: 100, name: "Administrator", color: null, builtInIcon: "crown", isCreator: false, isFallback: true },
    },
    {
      caseName: "no tag event uses built-in Moderator",
      ctx: makeContext(),
      level: 50,
      isCreator: false,
      expected: { key: "level:50", level: 50, name: "Moderator", color: null, builtInIcon: "gavel", isCreator: false, isFallback: true },
    },
    {
      caseName: "no tag event uses built-in Member",
      ctx: makeContext(),
      level: 0,
      isCreator: false,
      expected: { key: "level:0", level: 0, name: "Member", color: null, builtInIcon: "user", isCreator: false, isFallback: true },
    },
    {
      caseName: "no tag event inherits nearest lower built-in for untagged level 75",
      ctx: makeContext(),
      level: 75,
      isCreator: false,
      expected: { key: "level:50", level: 50, name: "Moderator", color: null, builtInIcon: "gavel", isCreator: false, isFallback: true },
    },
    {
      caseName: "no tag event falls back to Level -1 below all built-ins",
      ctx: makeContext(),
      level: -1,
      isCreator: false,
      expected: { key: "level:-1", level: -1, name: "Level -1", color: null, builtInIcon: "user", isCreator: false, isFallback: true },
    },
    {
      caseName: "Cinny event resolves exact custom tag",
      ctx: makeContext({ source: "Cinny", tags: cinnyTags }),
      level: 25,
      isCreator: false,
      expected: { key: "level:25", level: 25, name: "Helper", color: null, builtInIcon: "user", isCreator: false, isFallback: false },
    },
    {
      caseName: "Cinny event inherits nearest lower tag for untagged level 75",
      ctx: makeContext({ source: "Cinny", tags: cinnyTags }),
      level: 75,
      isCreator: false,
      expected: { key: "level:50", level: 50, name: "Mod", color: "#30a46c", builtInIcon: "gavel", isCreator: false, isFallback: true },
    },
    {
      caseName: "Cinny event falls back to built-in Member when below lowest stored tag and at users_default",
      ctx: makeContext({ source: "Cinny", tags: cinnyTags }),
      level: 0,
      isCreator: false,
      expected: { key: "level:0", level: 0, name: "Member", color: null, builtInIcon: "user", isCreator: false, isFallback: true },
    },
    {
      caseName: "Cinny event falls back to Level 10 when below lowest stored tag and not users_default",
      ctx: makeContext({ source: "Cinny", tags: cinnyTags }),
      level: 10,
      isCreator: false,
      expected: { key: "level:10", level: 10, name: "Level 10", color: null, builtInIcon: "user", isCreator: false, isFallback: true },
    },
    {
      caseName: "MSC3949-only event resolves and inherits nearest lower tag",
      ctx: makeContext({ source: "Msc3949", tags: mscTags }),
      level: 60,
      isCreator: false,
      expected: { key: "level:50", level: 50, name: "Guide", color: "#3b82f6", builtInIcon: "gavel", isCreator: false, isFallback: true },
    },
    {
      caseName: "non-zero users_default resolves as Member and inherits for higher untagged levels",
      ctx: makeContext({ usersDefault: 10 }),
      level: 25,
      isCreator: false,
      expected: { key: "level:10", level: 10, name: "Member", color: null, builtInIcon: "user", isCreator: false, isFallback: true },
    },
    {
      caseName: "non-zero users_default falls back to Level 5 below users_default",
      ctx: makeContext({ usersDefault: 10 }),
      level: 5,
      isCreator: false,
      expected: { key: "level:5", level: 5, name: "Level 5", color: null, builtInIcon: "user", isCreator: false, isFallback: true },
    },
    {
      caseName: "v12 creator always resolves to Creator above numeric tags",
      ctx: makeContext({ source: "Cinny", tags: cinnyTags }),
      level: null,
      isCreator: true,
      expected: { key: "creator", level: null, name: "Creator", color: null, builtInIcon: "crown", isCreator: true, isFallback: false },
    },
  ])("$caseName", ({ ctx, level, isCreator, expected }) => {
    const resolved = resolveTag(level, isCreator, ctx);
    expect(resolved).toMatchObject(expected);
  });

  it("groups creators first, then descending levels, inheriting nearest lower tag", () => {
    const ctx = makeContext({ source: "Cinny", tags: cinnyTags });
    const members = [
      makeMember({ user_id: "@zoe:example.org", display_name: "Zoe", power_level: 75 }),
      makeMember({ user_id: "@carol:example.org", display_name: "Carol", power_level: 25 }),
      makeMember({ user_id: "@founder:example.org", display_name: "Founder", power_level: null, is_creator: true, role: MemberRole.Administrator }),
      makeMember({ user_id: "@bob:example.org", display_name: "Bob", power_level: 50, role: MemberRole.Moderator }),
      makeMember({ user_id: "@alice:example.org", display_name: "Alice", power_level: 100, role: MemberRole.Administrator }),
      makeMember({ user_id: "@dave:example.org", display_name: "Dave", power_level: 0 }),
    ];

    const groups = groupMembersByTag(members, ctx);
    expect(groups.map((group) => ({
      key: group.tag.key,
      name: group.tag.name,
      members: group.members.map((entry) => entry.display_name),
    }))).toEqual([
      { key: "creator", name: "Creator", members: ["Founder"] },
      { key: "level:100", name: "Admin", members: ["Alice"] },
      { key: "level:50", name: "Mod", members: ["Bob", "Zoe"] },
      { key: "level:25", name: "Helper", members: ["Carol"] },
      { key: "level:0", name: "Member", members: ["Dave"] },
    ]);
  });

  it("restricts assignableTags to levels at or below actor level, while creators see all", () => {
    const ctx = makeContext({ source: "Cinny", tags: cinnyTags });

    const modOptions = assignableTags(ctx, { level: 50, isCreator: false }, 35);
    expect(modOptions.map((tag) => ({ level: tag.level, name: tag.name }))).toEqual([
      { level: 50, name: "Mod" },
      { level: 35, name: "Level 35" },
      { level: 25, name: "Helper" },
      { level: 0, name: "Member" },
    ]);

    const creatorOptions = assignableTags(ctx, { level: null, isCreator: true }, 150);
    expect(creatorOptions.map((tag) => ({ level: tag.level, name: tag.name }))).toEqual([
      { level: 150, name: "Level 150" },
      { level: 100, name: "Admin" },
      { level: 50, name: "Mod" },
      { level: 25, name: "Helper" },
      { level: 0, name: "Member" },
    ]);
  });

  it("checks authority using explicit creator flag instead of heuristics", () => {
    const creator = { userId: "@creator:example.org", level: null, isCreator: true };
    const admin = { userId: "@admin:example.org", level: 100, isCreator: false };
    const mod = { userId: "@mod:example.org", level: 50, isCreator: false };

    expect(canActorManageTarget(creator, creator)).toBe(false);
    expect(canActorManageTarget(creator, admin)).toBe(false);
    expect(canActorManageTarget(admin, creator)).toBe(true);
    expect(canActorManageTarget(mod, admin)).toBe(true);
    expect(canActorManageTarget(admin, admin)).toBe(false);
    expect(canActorManageTarget(admin, mod)).toBe(false);
  });

  it("identifies untagged numeric levels in use while ignoring creators and tagged levels", () => {
    const levels: RoomPowerLevelState = {
      defaults: {
        users_default: 0,
        events_default: 0,
        state_default: 50,
        invite: 0,
        kick: 50,
        ban: 50,
        redact: 50,
        notifications_room: 50,
      },
      events: [],
      users: [],
      current_user_id: "@founder:example.org",
      current_user_power_level: null,
      creator_user_ids: ["@founder:example.org"],
      current_user_is_creator: true,
      can_edit: true,
    };

    const members = [
      makeMember({ user_id: "@founder:example.org", power_level: null, is_creator: true }),
      makeMember({ user_id: "@alice:example.org", power_level: 100 }),
      makeMember({ user_id: "@bob:example.org", power_level: 25 }),
      makeMember({ user_id: "@carol:example.org", power_level: 25 }),
      makeMember({ user_id: "@dave:example.org", power_level: 75 }),
    ];

    expect(untaggedLevelsInUse(members, levels, [{ level: 100, name: "Admin", color: null, icon: null }])).toEqual([
      { level: 75, memberCount: 1 },
      { level: 25, memberCount: 2 },
    ]);

    const resolvedCreator = resolveMemberTag(members[0]!, makeContext({ source: "Cinny", tags: cinnyTags }), levels);
    expect(resolvedCreator.isCreator).toBe(true);
  });

  it("createUserTagLookup resolves level-0 (users_default), explicit, creator, and departed users in O(1) without members", () => {
    const levels: RoomPowerLevelState = {
      defaults: {
        users_default: 0,
        events_default: 0,
        state_default: 50,
        invite: 0,
        kick: 50,
        ban: 50,
        redact: 50,
        notifications_room: 50,
      },
      events: [],
      users: [
        { user_id: "@mod:example.org", display_name: "Mod", avatar_url: null, power_level: 50, can_edit: true },
        { user_id: "@muted:example.org", display_name: "Muted", avatar_url: null, power_level: -10, can_edit: true },
      ],
      current_user_id: "@founder:example.org",
      current_user_power_level: null,
      creator_user_ids: ["@founder:example.org"],
      current_user_is_creator: true,
      can_edit: true,
    };

    const customLevelZeroTags: PowerLevelTag[] = [
      { level: 50, name: "Guide", color: "#30a46c", icon: null },
      { level: 0, name: "Citizen", color: "#3b82f6", icon: { kind: "emoji", value: "🌱" } },
    ];
    const ctx = makeContext({ source: "Cinny", tags: customLevelZeroTags });

    // No `members` passed at all — resolves 100% of users including level-0 custom tags & departed senders.
    const lookup = createUserTagLookup({ ctx, powerLevels: levels });
    expect(lookup.get("@founder:example.org")).toMatchObject({ name: "Creator", isCreator: true });
    expect(lookup.get("@mod:example.org")).toMatchObject({ name: "Guide", color: "#30a46c", level: 50 });
    expect(lookup.get("@regular:example.org")).toMatchObject({
      name: "Citizen",
      color: "#3b82f6",
      icon: { kind: "emoji", value: "🌱" },
      level: 0,
      isFallback: false,
    });
    expect(lookup.get("@departed:example.org")).toMatchObject({
      name: "Citizen",
      color: "#3b82f6",
      level: 0,
    });
    expect(lookup.get("@muted:example.org")).toMatchObject({
      name: "Level -10",
      level: -10,
      isFallback: true,
    });

    // Tags defined below users_default (e.g., level -5 when users_default = 0) still apply via inheritance.
    const negativeTagCtx = makeContext({
      source: "Cinny",
      tags: [{ level: -5, name: "Everyone", color: "#a855f7", icon: null }],
    });
    const inheritedLookup = createUserTagLookup({ ctx: negativeTagCtx, powerLevels: levels });
    expect(inheritedLookup.get("@regular:example.org")).toMatchObject({
      name: "Everyone",
      color: "#a855f7",
      level: -5,
    });

    // When powerLevels is null and no members are provided, lookup returns undefined.
    const emptyLookup = createUserTagLookup({ ctx, powerLevels: null });
    expect(emptyLookup.get("@regular:example.org")).toBeUndefined();
  });
});
