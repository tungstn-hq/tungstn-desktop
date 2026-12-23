import type {
  ErrorKind,
  SpaceBranchPagination,
  SpaceBranchRoom,
  SpaceBranchSnapshot,
} from "@/core/types";
import { RoomType } from "@/core/types";
import {
  appendSpacePath,
  pathContainsRoom,
  spacePathKey,
  type SpaceNavigationPath,
} from "./space-navigation-path";

export const MAX_VISIBLE_SPACE_DEPTH = 32;

export interface SpaceBranchLoadError {
  kind: ErrorKind | null;
  message: string;
  retryable: boolean;
}

export interface VisibleSpaceBranch {
  snapshot: SpaceBranchSnapshot | null;
  loading: boolean;
  paginating: boolean;
  error: SpaceBranchLoadError | null;
  paginationError: SpaceBranchLoadError | null;
}

export interface VisibleSpaceRoomRow {
  kind: "room";
  key: string;
  room: SpaceBranchRoom;
  parentSpaceId: string;
  path: SpaceNavigationPath;
  level: number;
  expanded: boolean;
  expandable: boolean;
  repeatedAncestor: boolean;
  depthLimited: boolean;
}

export interface VisibleSpaceBranchStatusRow {
  kind: "branchStatus";
  key: string;
  branchId: string;
  parentPath: SpaceNavigationPath;
  level: number;
  status: "loading" | "error" | "paginationError" | "loadMore" | "paginating";
  error: SpaceBranchLoadError | null;
}

export type VisibleSpaceItem =
  | VisibleSpaceRoomRow
  | VisibleSpaceBranchStatusRow;

interface BuildVisibleSpaceItemsOptions {
  rootSpaceId: string;
  branches: ReadonlyMap<string, VisibleSpaceBranch>;
  expandedPathKeys: ReadonlySet<string>;
  maxDepth?: number;
}

function paginationEnded(pagination: SpaceBranchPagination): boolean {
  return typeof pagination === "object" && pagination.Idle.end_reached;
}

function branchStatusRow(
  branchId: string,
  parentPath: SpaceNavigationPath,
  level: number,
  status: VisibleSpaceBranchStatusRow["status"],
  error: SpaceBranchLoadError | null = null,
): VisibleSpaceBranchStatusRow {
  return {
    kind: "branchStatus",
    key: `${spacePathKey(parentPath)}:${status}`,
    branchId,
    parentPath,
    level,
    status,
    error,
  };
}

export function buildVisibleSpaceItems({
  rootSpaceId,
  branches,
  expandedPathKeys,
  maxDepth = MAX_VISIBLE_SPACE_DEPTH,
}: BuildVisibleSpaceItemsOptions): VisibleSpaceItem[] {
  const items: VisibleSpaceItem[] = [];
  const rootPath: SpaceNavigationPath = [rootSpaceId];

  const appendBranch = (
    branchId: string,
    branchPath: SpaceNavigationPath,
    level: number,
  ) => {
    const branch = branches.get(branchId);
    if (!branch?.snapshot) {
      if (branch?.loading) {
        items.push(branchStatusRow(branchId, branchPath, level, "loading"));
      } else if (branch?.error) {
        items.push(
          branchStatusRow(branchId, branchPath, level, "error", branch.error),
        );
      }
      return;
    }

    for (const room of branch.snapshot.rooms) {
      const path = appendSpacePath(branchPath, room.room_id);
      const key = spacePathKey(path);
      const isSpace = room.room_type === RoomType.Space;
      const repeatedAncestor = pathContainsRoom(branchPath, room.room_id);
      const depthLimited = level >= maxDepth;
      const expandable =
        isSpace
        && room.membership === "Joined"
        && !repeatedAncestor
        && !depthLimited;
      const expanded = expandable && expandedPathKeys.has(key);

      items.push({
        kind: "room",
        key,
        room,
        parentSpaceId: branchId,
        path,
        level,
        expanded,
        expandable,
        repeatedAncestor,
        depthLimited,
      });

      if (expanded) {
        appendBranch(room.room_id, path, level + 1);
      }
    }

    if (branch.error) {
      items.push(
        branchStatusRow(branchId, branchPath, level, "error", branch.error),
      );
    } else if (branch.paginationError) {
      items.push(
        branchStatusRow(
          branchId,
          branchPath,
          level,
          "paginationError",
          branch.paginationError,
        ),
      );
    } else if (branch.paginating || branch.snapshot.pagination === "Loading") {
      items.push(branchStatusRow(branchId, branchPath, level, "paginating"));
    } else if (!paginationEnded(branch.snapshot.pagination)) {
      items.push(branchStatusRow(branchId, branchPath, level, "loadMore"));
    }
  };

  appendBranch(rootSpaceId, rootPath, 1);
  return items;
}
