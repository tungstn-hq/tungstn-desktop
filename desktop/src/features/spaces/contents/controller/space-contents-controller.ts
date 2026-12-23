import { CoreCommandError } from "@/core/bridge/common";
import type {
  SpaceBranchRoom,
  SpaceBranchSnapshot,
} from "@/core/types";
import {
  buildVisibleSpaceItems,
  type SpaceBranchLoadError,
  type VisibleSpaceBranch,
  type VisibleSpaceItem,
  type VisibleSpaceRoomRow,
} from "../model/visible-space-rows";
import { spacePathKey } from "../model/space-navigation-path";

export type { SpaceBranchLoadError } from "../model/visible-space-rows";

export interface SpaceContentsControllerSnapshot {
  clientId: string;
  rootSpaceId: string;
  root: SpaceBranchRoom | null;
  rootLoading: boolean;
  rootError: SpaceBranchLoadError | null;
  items: VisibleSpaceItem[];
  focusedRowKey: string | null;
}

export interface SpaceBranchApi {
  open(clientId: string, spaceId: string): Promise<SpaceBranchSnapshot>;
  snapshot(clientId: string, branchId: string): Promise<SpaceBranchSnapshot>;
  paginate(clientId: string, branchId: string): Promise<SpaceBranchSnapshot>;
  reset(clientId: string, branchId: string): Promise<SpaceBranchSnapshot>;
  close(clientId: string, branchId: string): Promise<void>;
}

export interface SpaceContentsControllerOptions {
  clientId: string;
  rootSpaceId: string;
  api: SpaceBranchApi;
  maxDepth?: number;
}

interface MutableBranchState extends VisibleSpaceBranch {
  requestSerial: number;
  openPromise: Promise<void> | null;
  refreshPromise: Promise<void> | null;
  paginatePromise: Promise<void> | null;
}

type SpaceContentsListener = (
  snapshot: SpaceContentsControllerSnapshot,
) => void;

function emptyBranchState(): MutableBranchState {
  return {
    snapshot: null,
    loading: false,
    paginating: false,
    error: null,
    paginationError: null,
    requestSerial: 0,
    openPromise: null,
    refreshPromise: null,
    paginatePromise: null,
  };
}

function projectLoadError(error: unknown): SpaceBranchLoadError {
  if (error instanceof CoreCommandError) {
    return {
      kind: error.kind,
      message: error.message,
      retryable:
        error.kind === "Network"
        || error.kind === "Timeout"
        || error.kind === "Io",
    };
  }

  return {
    kind: null,
    message: error instanceof Error ? error.message : String(error),
    retryable: false,
  };
}

export class SpaceContentsController {
  private readonly clientId: string;
  private readonly rootSpaceId: string;
  private readonly api: SpaceBranchApi;
  private readonly maxDepth: number | undefined;
  private readonly branches = new Map<string, MutableBranchState>();
  private readonly expandedPathKeys = new Set<string>();
  private readonly listeners = new Set<SpaceContentsListener>();
  private focusedRowKey: string | null = null;
  private closed = false;
  private snapshot: SpaceContentsControllerSnapshot;

  constructor(options: SpaceContentsControllerOptions) {
    this.clientId = options.clientId;
    this.rootSpaceId = options.rootSpaceId;
    this.api = options.api;
    this.maxDepth = options.maxDepth;
    this.snapshot = this.buildSnapshot();
  }

  subscribe(listener: SpaceContentsListener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): SpaceContentsControllerSnapshot {
    return this.snapshot;
  }

  open(): Promise<void> {
    if (this.closed) return Promise.resolve();
    const rootBranch = this.branches.get(this.rootSpaceId);
    if (rootBranch?.snapshot) {
      return Promise.all(
        [...this.branches.keys()].map((branchId) =>
          this.refreshBranch(branchId),
        ),
      ).then(() => undefined);
    }
    return this.openBranch(this.rootSpaceId);
  }

  /** Discard this generation's cached rows and in-flight results after native teardown. */
  retire(): void {
    if (this.closed) return;
    this.closed = true;
    this.branches.clear();
    this.expandedPathKeys.clear();
    this.focusedRowKey = null;
    this.emit();
  }

  hasBranch(branchId: string): boolean {
    return this.branches.has(branchId);
  }

  async close(shouldCloseBranch: (branchId: string) => boolean = () => true): Promise<void> {
    const branchIds = [...this.branches.keys()];
    this.retire();
    await Promise.allSettled(
      branchIds.filter(shouldCloseBranch).map((branchId) => this.api.close(this.clientId, branchId)),
    );
  }

  setFocusedRow(rowKey: string | null): void {
    if (this.focusedRowKey === rowKey) return;
    this.focusedRowKey = rowKey;
    this.emit();
  }

  toggleExpanded(row: VisibleSpaceRoomRow): Promise<void> {
    if (!row.expandable) return Promise.resolve();
    const key = spacePathKey(row.path);
    if (this.expandedPathKeys.delete(key)) {
      this.emit();
      return Promise.resolve();
    }

    this.expandedPathKeys.add(key);
    this.emit();
    return this.openBranch(row.room.room_id);
  }

  expand(row: VisibleSpaceRoomRow): Promise<void> {
    if (!row.expandable || row.expanded) return Promise.resolve();
    this.expandedPathKeys.add(spacePathKey(row.path));
    this.emit();
    return this.openBranch(row.room.room_id);
  }

  collapse(row: VisibleSpaceRoomRow): void {
    if (!row.expanded) return;
    this.expandedPathKeys.delete(spacePathKey(row.path));
    this.emit();
  }

  paginate(branchId: string): Promise<void> {
    const branch = this.branches.get(branchId);
    if (!branch?.snapshot) {
      return Promise.resolve();
    }
    if (branch.openPromise) {
      return branch.openPromise.then(() => this.paginate(branchId));
    }
    if (branch.refreshPromise) {
      return branch.refreshPromise.then(() => this.paginate(branchId));
    }
    if (branch.paginatePromise) {
      return branch?.paginatePromise ?? Promise.resolve();
    }

    branch.paginating = true;
    branch.paginationError = null;
    const requestSerial = ++branch.requestSerial;
    this.emit();
    const request = this.api
      .paginate(this.clientId, branchId)
      .then((snapshot) => {
        if (!this.accepts(branch, requestSerial)) return;
        branch.snapshot = snapshot;
      })
      .catch((error: unknown) => {
        if (!this.accepts(branch, requestSerial)) return;
        branch.paginationError = projectLoadError(error);
      })
      .finally(() => {
        if (this.accepts(branch, requestSerial)) {
          branch.paginating = false;
          branch.paginatePromise = null;
          this.emit();
        }
      });
    branch.paginatePromise = request;
    return request;
  }

  reset(branchId: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    const branch = this.ensureBranchState(branchId);
    if (branch.openPromise) return branch.openPromise;
    if (branch.paginatePromise) {
      return branch.paginatePromise.then(() => this.reset(branchId));
    }
    if (branch.refreshPromise) {
      return branch.refreshPromise.then(() => this.reset(branchId));
    }
    const requestSerial = ++branch.requestSerial;
    branch.loading = !branch.snapshot;
    branch.paginating = false;
    branch.error = null;
    branch.paginationError = null;
    this.emit();
    const request = this.api
      .reset(this.clientId, branchId)
      .then((snapshot) => {
        if (!this.accepts(branch, requestSerial)) return;
        branch.snapshot = snapshot;
      })
      .catch((error: unknown) => {
        if (!this.accepts(branch, requestSerial)) return;
        branch.error = projectLoadError(error);
      })
      .finally(() => {
        if (this.accepts(branch, requestSerial)) {
          branch.loading = false;
          branch.openPromise = null;
          this.emit();
        }
      });
    branch.openPromise = request;
    return request;
  }

  handleBranchUpdated(event: {
    client_id: string;
    branch_id: string;
    revision: number;
  }): Promise<void> {
    if (event.client_id !== this.clientId) return Promise.resolve();
    const branch = this.branches.get(event.branch_id);
    if (!branch || event.revision <= (branch.snapshot?.revision ?? -1)) {
      return Promise.resolve();
    }
    return this.refreshBranch(event.branch_id);
  }

  private openBranch(branchId: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    const branch = this.ensureBranchState(branchId);
    if (branch.snapshot) return Promise.resolve();
    if (branch.openPromise) return branch.openPromise;

    const requestSerial = ++branch.requestSerial;
    branch.loading = true;
    branch.error = null;
    this.emit();
    const request = this.api
      .open(this.clientId, branchId)
      .then((snapshot) => {
        if (!this.accepts(branch, requestSerial)) return;
        branch.snapshot = snapshot;
      })
      .catch((error: unknown) => {
        if (!this.accepts(branch, requestSerial)) return;
        branch.error = projectLoadError(error);
      })
      .finally(() => {
        if (this.accepts(branch, requestSerial)) {
          branch.loading = false;
          branch.openPromise = null;
          this.emit();
        }
      });
    branch.openPromise = request;
    return request;
  }

  private refreshBranch(branchId: string): Promise<void> {
    const branch = this.branches.get(branchId);
    if (!branch) return Promise.resolve();
    if (branch.openPromise) {
      return branch.openPromise.then(() => this.refreshBranch(branchId));
    }
    if (branch.paginatePromise) {
      return branch.paginatePromise.then(() => this.refreshBranch(branchId));
    }
    if (branch.refreshPromise) {
      return branch.refreshPromise;
    }

    const requestSerial = ++branch.requestSerial;
    const request = this.api
      .snapshot(this.clientId, branchId)
      .then((snapshot) => {
        if (!this.accepts(branch, requestSerial)) return;
        if (snapshot.revision >= (branch.snapshot?.revision ?? -1)) {
          branch.snapshot = snapshot;
        }
      })
      .catch((error: unknown) => {
        if (!this.accepts(branch, requestSerial)) return;
        branch.error = projectLoadError(error);
      })
      .finally(() => {
        if (this.accepts(branch, requestSerial)) {
          branch.refreshPromise = null;
          this.emit();
        }
      });
    branch.refreshPromise = request;
    return request;
  }

  private ensureBranchState(branchId: string): MutableBranchState {
    const existing = this.branches.get(branchId);
    if (existing) return existing;
    const branch = emptyBranchState();
    this.branches.set(branchId, branch);
    return branch;
  }

  private accepts(branch: MutableBranchState, requestSerial: number): boolean {
    return !this.closed && branch.requestSerial === requestSerial;
  }

  private buildSnapshot(): SpaceContentsControllerSnapshot {
    const rootBranch = this.branches.get(this.rootSpaceId);
    return {
      clientId: this.clientId,
      rootSpaceId: this.rootSpaceId,
      root: rootBranch?.snapshot?.space ?? null,
      rootLoading: rootBranch?.loading ?? false,
      rootError: rootBranch?.error ?? null,
      items: buildVisibleSpaceItems({
        rootSpaceId: this.rootSpaceId,
        branches: this.branches,
        expandedPathKeys: this.expandedPathKeys,
        maxDepth: this.maxDepth,
      }),
      focusedRowKey: this.focusedRowKey,
    };
  }

  private emit(): void {
    this.snapshot = this.buildSnapshot();
    for (const listener of this.listeners) listener(this.snapshot);
  }
}
