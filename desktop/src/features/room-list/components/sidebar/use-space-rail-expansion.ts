import { useCallback, useEffect, useMemo, useReducer } from "react";
import type { SpaceRailGroup } from "@/core/types";

interface RevealSuppression {
  groupId: string;
  activeSpaceId: string;
}

export interface SpaceRailExpansionState {
  expandedGroupIds: ReadonlySet<string>;
  suppressedReveal: RevealSuppression | null;
}

export type SpaceRailExpansionAction =
  | {
    type: "reconcile-active-space";
    activeSpaceId: string | null;
    activeGroupId: string | null;
  }
  | {
    type: "toggle-group";
    groupId: string;
    activeSpaceId: string | null;
    activeGroupId: string | null;
  };

export const INITIAL_SPACE_RAIL_EXPANSION_STATE: SpaceRailExpansionState = {
  expandedGroupIds: new Set(),
  suppressedReveal: null,
};

function setGroupExpanded(
  groupIds: ReadonlySet<string>,
  groupId: string,
  isExpanded: boolean,
): ReadonlySet<string> {
  if (groupIds.has(groupId) === isExpanded) return groupIds;
  const next = new Set(groupIds);
  if (isExpanded) next.add(groupId);
  else next.delete(groupId);
  return next;
}

function suppressesActiveReveal(
  suppression: RevealSuppression | null,
  activeSpaceId: string | null,
  activeGroupId: string | null,
): boolean {
  return suppression !== null
    && suppression.activeSpaceId === activeSpaceId
    && suppression.groupId === activeGroupId;
}

export function spaceRailExpansionReducer(
  state: SpaceRailExpansionState,
  action: SpaceRailExpansionAction,
): SpaceRailExpansionState {
  const currentSuppression =
    state.suppressedReveal?.activeSpaceId === action.activeSpaceId
      ? state.suppressedReveal
      : null;

  if (action.type === "reconcile-active-space") {
    const expandedGroupIds =
      action.activeGroupId
      && !suppressesActiveReveal(
        currentSuppression,
        action.activeSpaceId,
        action.activeGroupId,
      )
        ? setGroupExpanded(
          state.expandedGroupIds,
          action.activeGroupId,
          true,
        )
        : state.expandedGroupIds;

    if (
      expandedGroupIds === state.expandedGroupIds
      && currentSuppression === state.suppressedReveal
    ) {
      return state;
    }

    return {
      expandedGroupIds,
      suppressedReveal: currentSuppression,
    };
  }

  const isExpanding = !state.expandedGroupIds.has(action.groupId);
  let suppressedReveal = currentSuppression;
  if (isExpanding && currentSuppression?.groupId === action.groupId) {
    suppressedReveal = null;
  } else if (
    !isExpanding
    && action.activeSpaceId !== null
    && action.activeGroupId === action.groupId
  ) {
    suppressedReveal = {
      groupId: action.groupId,
      activeSpaceId: action.activeSpaceId,
    };
  }

  return {
    expandedGroupIds: setGroupExpanded(
      state.expandedGroupIds,
      action.groupId,
      isExpanding,
    ),
    suppressedReveal,
  };
}

export function findActiveChildGroupId(
  groups: readonly SpaceRailGroup[],
  activeSpaceId: string | null,
): string | null {
  if (!activeSpaceId) return null;
  return groups.find((group) =>
    group.children.some((child) => child.space_id === activeSpaceId),
  )?.parent.space_id ?? null;
}

export function useSpaceRailExpansion(
  groups: readonly SpaceRailGroup[],
  activeSpaceId: string | null,
) {
  const activeGroupId = useMemo(
    () => findActiveChildGroupId(groups, activeSpaceId),
    [activeSpaceId, groups],
  );
  const [state, dispatch] = useReducer(
    spaceRailExpansionReducer,
    INITIAL_SPACE_RAIL_EXPANSION_STATE,
  );

  useEffect(() => {
    dispatch({
      type: "reconcile-active-space",
      activeSpaceId,
      activeGroupId,
    });
  }, [activeGroupId, activeSpaceId]);

  const toggleGroup = useCallback((groupId: string) => {
    dispatch({
      type: "toggle-group",
      groupId,
      activeSpaceId,
      activeGroupId,
    });
  }, [activeGroupId, activeSpaceId]);

  return {
    expandedGroupIds: state.expandedGroupIds,
    toggleGroup,
  };
}
