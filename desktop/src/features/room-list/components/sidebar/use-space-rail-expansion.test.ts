import { describe, expect, it } from "vitest";
import {
  INITIAL_SPACE_RAIL_EXPANSION_STATE,
  spaceRailExpansionReducer,
  type SpaceRailExpansionState,
} from "./use-space-rail-expansion";

const parentId = "!parent:example.org";
const childId = "!child:example.org";

function revealActiveChild(
  state: SpaceRailExpansionState = INITIAL_SPACE_RAIL_EXPANSION_STATE,
): SpaceRailExpansionState {
  return spaceRailExpansionReducer(state, {
    type: "reconcile-active-space",
    activeSpaceId: childId,
    activeGroupId: parentId,
  });
}

describe("space rail expansion reducer", () => {
  it("automatically reveals the group containing the active child", () => {
    const state = revealActiveChild();

    expect(state.expandedGroupIds.has(parentId)).toBe(true);
  });

  it("preserves an explicit collapse across list and hierarchy refreshes", () => {
    const expanded = revealActiveChild();
    const collapsed = spaceRailExpansionReducer(expanded, {
      type: "toggle-group",
      groupId: parentId,
      activeSpaceId: childId,
      activeGroupId: parentId,
    });

    const afterEquivalentRefresh = revealActiveChild(collapsed);
    const whileHierarchyIsMissing = spaceRailExpansionReducer(
      afterEquivalentRefresh,
      {
        type: "reconcile-active-space",
        activeSpaceId: childId,
        activeGroupId: null,
      },
    );
    const afterHierarchyReturns = revealActiveChild(whileHierarchyIsMissing);

    expect(collapsed.expandedGroupIds.has(parentId)).toBe(false);
    expect(afterEquivalentRefresh.expandedGroupIds.has(parentId)).toBe(false);
    expect(afterHierarchyReturns.expandedGroupIds.has(parentId)).toBe(false);
  });

  it("reveals the group again after navigating away and back", () => {
    const expanded = revealActiveChild();
    const collapsed = spaceRailExpansionReducer(expanded, {
      type: "toggle-group",
      groupId: parentId,
      activeSpaceId: childId,
      activeGroupId: parentId,
    });
    const away = spaceRailExpansionReducer(collapsed, {
      type: "reconcile-active-space",
      activeSpaceId: null,
      activeGroupId: null,
    });
    const returned = revealActiveChild(away);

    expect(returned.expandedGroupIds.has(parentId)).toBe(true);
    expect(returned.suppressedReveal).toBeNull();
  });

  it("clears the suppression when the user expands the group", () => {
    const expanded = revealActiveChild();
    const collapsed = spaceRailExpansionReducer(expanded, {
      type: "toggle-group",
      groupId: parentId,
      activeSpaceId: childId,
      activeGroupId: parentId,
    });
    const manuallyExpanded = spaceRailExpansionReducer(collapsed, {
      type: "toggle-group",
      groupId: parentId,
      activeSpaceId: childId,
      activeGroupId: parentId,
    });

    expect(manuallyExpanded.expandedGroupIds.has(parentId)).toBe(true);
    expect(manuallyExpanded.suppressedReveal).toBeNull();
  });
});
