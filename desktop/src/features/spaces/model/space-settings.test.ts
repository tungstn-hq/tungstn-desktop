import { describe, expect, it } from "vitest";
import {
  type RoomVersionsCapability,
  type SpaceSettingsState,
  type SpaceSummary,
} from "@/core/types";
import {
  canUpgradeSpace,
  colorForSpaceId,
  defaultSpacePermissions,
  historyVisibilityLabel,
  joinRuleLabel,
  recommendedSpaceUpgradeVersion,
  spaceUpgradeDisabledReason,
} from "./space-settings";

const upgrade = {
  predecessor_room_id: null,
  successor_room_id: null,
  successor_reason: null,
};

function makeSpace(spaceId: string, overrides: Partial<SpaceSummary> = {}): SpaceSummary {
  return {
    client_id: "client-1",
    space_id: spaceId,
    display_name: "Child space",
    order: null,
    avatar_url: "mxc://space-avatar",
    banner_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade,
    membership: "Joined",
    ...overrides,
  };
}

function makeSettings(): SpaceSettingsState {
  return {
    permissions: defaultSpacePermissions,
    join_rule: "Invite",
    join_rule_raw: "invite",
    guest_access: "Forbidden",
    guest_access_raw: "forbidden",
    history_visibility: "Shared",
    history_visibility_raw: "shared",
    canonical_alias: null,
    alt_aliases: [],
    permalink: null,
    directory_visibility: "Private",
    directory_visibility_raw: "private",
    directory_visibility_supported: true,
    can_change_directory_visibility: true,
    room_version: "10",
    room_type: "m.space",
    upgrade,
    member_count: 1,
  };
}

describe("space settings model", () => {
  it("labels protocol enum values for settings controls", () => {
    expect(joinRuleLabel("Invite")).toBe("Invite only");
    expect(joinRuleLabel("KnockRestricted")).toBe("Knock restricted");
    expect(historyVisibilityLabel("WorldReadable")).toBe("World readable");
  });

  it("derives a stable color for a space id", () => {
    expect(colorForSpaceId("!space:example.org")).toBe(colorForSpaceId("!space:example.org"));
    expect(colorForSpaceId("!space:example.org")).toMatch(/^#[0-9a-f]{6}$/);
  });

  it("enables space upgrades when the homeserver default version differs", () => {
    const space = makeSpace("!space:example.org");
    const settings = makeSettings();
    const capability: RoomVersionsCapability = {
      default_version: "11",
      available: [
        { version: "10", stability: "Stable" },
        { version: "11", stability: "Stable" },
      ],
    };

    expect(recommendedSpaceUpgradeVersion({ capability, settings, space })).toBe("11");
    expect(canUpgradeSpace({
      capability,
      settings: {
        ...settings,
        permissions: { ...defaultSpacePermissions, can_upgrade_room: true },
      },
      space,
    })).toBe(true);
    expect(spaceUpgradeDisabledReason({ capability, settings: null, space })).toBe("settings-loading");
  });

  it("reports why space upgrades are disabled", () => {
    const space = makeSpace("!space:example.org");
    const settings = makeSettings();
    const capability: RoomVersionsCapability = {
      default_version: "11",
      available: [{ version: "11", stability: "Stable" }],
    };

    expect(spaceUpgradeDisabledReason({ capability: null, settings, space })).toBe("capability-loading");
    expect(spaceUpgradeDisabledReason({ capability, settings, space })).toBe("permission-denied");
    expect(
      spaceUpgradeDisabledReason({
        capability,
        settings: {
          ...makeSettings(),
          room_version: "11",
        },
        space,
      }),
    ).toBe("already-default");
    expect(
      spaceUpgradeDisabledReason({
        capability,
        settings,
        space: makeSpace("!space:example.org", {
          upgrade: {
            predecessor_room_id: null,
            successor_reason: null,
            successor_room_id: "!replacement:example.org",
          },
        }),
      }),
    ).toBe("already-replaced");
  });
});
