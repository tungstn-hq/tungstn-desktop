import * as spaceBridge from "@/core/bridge/spaces";
import type { OutdatedSpaceChild } from "../contents/model/space-room-upgrades";

export interface UpdateSpaceChildLinkOptions {
  clientId: string;
  parentSpaceId: string;
  oldChildId: string;
  successorId: string;
  successorAlreadyInBranch: boolean;
  addChild?: (
    clientId: string,
    parentSpaceId: string,
    childId: string,
  ) => Promise<void>;
  removeChild?: (
    clientId: string,
    parentSpaceId: string,
    childId: string,
  ) => Promise<void>;
}

export interface UpdateOutdatedSpaceChildLinksResult {
  successfulIds: string[];
  failures: Map<string, string>;
}

/**
 * Migrate a single space child link from a superseded room/space to its
 * replacement. Always links the replacement before unlinking the superseded
 * entry so a transient failure never leaves the space missing the room.
 */
export async function updateSpaceChildLink({
  clientId,
  parentSpaceId,
  oldChildId,
  successorId,
  successorAlreadyInBranch,
  addChild = spaceBridge.addSpaceChild,
  removeChild = spaceBridge.removeSpaceChild,
}: UpdateSpaceChildLinkOptions): Promise<void> {
  if (!successorAlreadyInBranch) {
    await addChild(clientId, parentSpaceId, successorId);
  }
  await removeChild(clientId, parentSpaceId, oldChildId);
}

export async function updateOutdatedSpaceChildLinks(
  clientId: string,
  parentSpaceId: string,
  targets: readonly OutdatedSpaceChild[],
  deps?: {
    addChild?: UpdateSpaceChildLinkOptions["addChild"];
    removeChild?: UpdateSpaceChildLinkOptions["removeChild"];
  },
): Promise<UpdateOutdatedSpaceChildLinksResult> {
  const successfulIds: string[] = [];
  const failures = new Map<string, string>();
  const linkedSuccessors = new Set<string>();

  for (const target of targets) {
    if (!target.replacement.canUpdateLink) {
      continue;
    }

    const oldChildId = target.row.room.room_id;
    const successorId = target.replacement.successorId;
    const alreadyLinked =
      target.replacement.successorAlreadyInBranch
      || linkedSuccessors.has(successorId);

    try {
      await updateSpaceChildLink({
        clientId,
        parentSpaceId,
        oldChildId,
        successorId,
        successorAlreadyInBranch: alreadyLinked,
        addChild: deps?.addChild,
        removeChild: deps?.removeChild,
      });
      linkedSuccessors.add(successorId);
      successfulIds.push(oldChildId);
    } catch (error) {
      failures.set(
        oldChildId,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  return { successfulIds, failures };
}
