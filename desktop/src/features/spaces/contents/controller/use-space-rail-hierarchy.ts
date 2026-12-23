import { useEffect, useState, useSyncExternalStore } from "react";
import { subscribeSpaceRail } from "@/core/bridge/space-rail";
import type { SpaceRailSnapshot } from "@/core/types";
import { subscribeWorkspaceGeneration, workspaceGeneration } from "@/stores/workspace-generation";

/** Display the native snapshot for the current workspace. */
export function useSpaceRailHierarchy(clientId: string | null): SpaceRailSnapshot | null {
  const workspace = useSyncExternalStore(subscribeWorkspaceGeneration, workspaceGeneration);
  const [state, setState] = useState<{ workspace: number; rail: SpaceRailSnapshot } | null>(null);
  useEffect(() => {
    if (!clientId) return;
    return subscribeSpaceRail(clientId, (rail) => {
      if (workspaceGeneration() === workspace) setState(rail ? { workspace, rail } : null);
    });
  }, [clientId, workspace]);
  return state?.workspace === workspace && state.rail.client_id === clientId ? state.rail : null;
}
