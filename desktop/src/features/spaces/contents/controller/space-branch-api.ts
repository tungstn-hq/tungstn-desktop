import * as spaceBridge from "@/core/bridge/spaces";
import type { SpaceBranchApi } from "./space-contents-controller";

/**
 * The shared SDK-owned Space branch boundary used by every hierarchy surface.
 *
 * Keeping this adapter in the Space feature prevents consumers from growing
 * their own Matrix hierarchy queries or state-event parsing.
 */
export const sdkSpaceBranchApi: SpaceBranchApi = {
  open: spaceBridge.openSpaceBranch,
  snapshot: spaceBridge.getSpaceBranchSnapshot,
  paginate: spaceBridge.paginateSpaceBranch,
  reset: spaceBridge.resetSpaceBranch,
  close: spaceBridge.closeSpaceBranch,
};
