import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { subscribeWorkspaceGeneration, workspaceGeneration } from "@/stores/workspace-generation";
import { onCoreEvent } from "@/core/bridge/events";
import {
  type SpaceContentsController,
  type SpaceContentsControllerSnapshot,
} from "./space-contents-controller";
import { sdkSpaceBranchApi } from "./space-branch-api";
import {
  getSpaceContentsController,
  releaseSpaceContentsController,
  retainSpaceContentsController,
} from "./space-contents-controller-registry";

export function useSpaceContents(
  clientId: string | null,
  rootSpaceId: string | null,
): {
  controller: SpaceContentsController | null;
  snapshot: SpaceContentsControllerSnapshot | null;
} {
  const workspace = useSyncExternalStore(subscribeWorkspaceGeneration, workspaceGeneration);
  const controller = useMemo(
    () =>
      clientId && rootSpaceId
        ? getSpaceContentsController({
            clientId,
            rootSpaceId,
            api: sdkSpaceBranchApi,
          })
        : null,
    [clientId, rootSpaceId, workspace],
  );
  const subscribe = useCallback(
    (onChange: () => void) => controller?.subscribe(onChange) ?? (() => undefined),
    [controller],
  );
  const snapshot = useSyncExternalStore(subscribe, () => controller?.getSnapshot() ?? null);

  useEffect(() => {
    if (!controller) return;
    retainSpaceContentsController(controller);
    const unsubscribeEvents = onCoreEvent((event) => {
      if (event.domain === "SpaceBranchUpdated") {
        void controller.handleBranchUpdated(event.payload);
      }
    });
    void controller.open();

    return () => {
      unsubscribeEvents();
      releaseSpaceContentsController(controller);
    };
  }, [controller]);

  return { controller, snapshot };
}
