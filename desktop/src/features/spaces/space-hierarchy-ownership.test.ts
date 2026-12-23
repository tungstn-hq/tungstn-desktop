import { describe, expect, it } from "vitest";

const sourceModules = import.meta.glob(
  [
    "/src/features/spaces/**/*.{ts,tsx}",
    "/src/core/bridge/spaces.ts",
    "/src/features/room-list/components/sidebar.tsx",
    "/src/features/room-list/components/sidebar/**/*.{ts,tsx}",
    "/src/core/types.ts",
  ],
  {
    query: "?raw",
    import: "default",
    eager: true,
  },
);

describe("space hierarchy ownership guardrails", () => {
  it("keeps legacy hierarchy commands and projections out of frontend code", () => {
    for (const [file, value] of Object.entries(sourceModules)) {
      if (
        typeof value !== "string"
        || file.endsWith("/space-hierarchy-ownership.test.ts")
      ) {
        continue;
      }
      expect(value, file).not.toMatch(
        /\b(?:getSpaceHierarchy|SpaceHierarchyEntry|SpaceHierarchyPage|SpaceHierarchyRequest|SpaceChildSummary|child_room_ids|child_space_ids)\b/,
      );
    }
  });

  it("keeps Matrix discovery, grouping, badge aggregation and replay reads out of the sidebar", () => {
    for (const [file, source] of Object.entries(sourceModules)) {
      if (typeof source !== "string" || !file.includes("components/sidebar") || file.includes(".test.")) continue;
      expect(source, file).not.toMatch(/\b(?:openSpaceBranch|paginateSpaceBranch|getSpaceRailSnapshot|getSpaceRoomFilters|buildSpaceRailGroups|resolveSpaceFilterRoomIds|useNotificationStore|useRoomOrderStore|aggregateSdkUnreadCounts)\b/);
    }
  });

  it("keeps generated bridge DTOs authoritative", () => {
    for (const [file, value] of Object.entries(sourceModules)) {
      if (
        typeof value !== "string"
        || file.endsWith("/space-hierarchy-ownership.test.ts")
      ) {
        continue;
      }
      expect(value, file).not.toMatch(
        /^\s*(?:export\s+)?(?:interface\s+(?:SpaceRailSnapshot|SpaceRailGroup|SpaceRailBadges|SpaceRailBadgeSnapshot|RailUnreadCounts|SpaceBranchSnapshot|SpaceBranchRoom|SpaceRoomFilter|SpaceSettingsState|SpaceSummary)\b|type\s+(?:SpaceRailSnapshot|SpaceRailGroup|SpaceRailBadges|SpaceRailBadgeSnapshot|RailUnreadCounts|SpaceBranchSnapshot|SpaceBranchRoom|SpaceRoomFilter|SpaceSettingsState|SpaceSummary)(?:\s*<[^=]*>)?\s*=)/m,
      );
    }
  });

  it("does not parse raw child events in hierarchy presentation code", () => {
    for (const [file, value] of Object.entries(sourceModules)) {
      if (
        typeof value !== "string"
        || file.endsWith("/space-hierarchy-ownership.test.ts")
        || file.endsWith("/tabs/roles/space-roles-settings-tab.tsx")
      ) {
        continue;
      }
      expect(value, file).not.toContain("m.space.child");
    }
  });
});
