import { useEffect, useState, useSyncExternalStore } from "react";
import { subscribeSpaceRail } from "@/core/bridge/space-rail";
import type { SpaceRailSnapshot } from "@/core/types";
import { useNotificationStore } from "@/stores/notification-store";
import { subscribeWorkspaceGeneration, workspaceGeneration } from "@/stores/workspace-generation";

/** Display the native snapshot for the current workspace. */
export function useSpaceRailHierarchy(clientId: string | null): SpaceRailSnapshot | null {
  const workspace = useSyncExternalStore(subscribeWorkspaceGeneration, workspaceGeneration);
  const [state, setState] = useState<{ workspace: number; rail: SpaceRailSnapshot } | null>(null);
  useEffect(() => {
    if (!clientId) return;
    return subscribeSpaceRail(clientId, (rail) => {
      if (workspaceGeneration() !== workspace) return;
      if (rail) {
        const railSpaceIds = new Set<string>();
        for (const group of rail.groups) {
          railSpaceIds.add(group.parent.space_id);
          for (const child of group.children) {
            railSpaceIds.add(child.space_id);
          }
        }
        useNotificationStore.getState().applySpaceRailNotifications(
          rail.client_id,
          rail.generation,
          rail.badge_snapshot.revision,
          rail.badge_snapshot.badges.space_notifications,
          rail.badge_snapshot.badges.spaces,
          railSpaceIds,
        );
      }
      setState(rail ? { workspace, rail } : null);
    });
  }, [clientId, workspace]);
  return state?.workspace === workspace && state.rail.client_id === clientId ? state.rail : null;
}
