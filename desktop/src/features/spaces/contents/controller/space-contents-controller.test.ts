import { describe, expect, it, vi } from "vitest";
import type {
  RoomJoinRule,
  RoomMembership,
  SpaceBranchRoom,
  SpaceBranchSnapshot,
} from "@/core/types";
import { RoomType } from "@/core/types";
import {
  SpaceContentsController,
  type SpaceBranchApi,
} from "./space-contents-controller";
import type { VisibleSpaceRoomRow } from "../model/visible-space-rows";

function room(
  roomId: string,
  options: {
    name?: string;
    roomType?: (typeof RoomType)[keyof typeof RoomType];
    membership?: RoomMembership;
    joinRule?: RoomJoinRule;
    childrenCount?: number;
  } = {},
): SpaceBranchRoom {
  return {
    room_id: roomId,
    canonical_alias: null,
    name: options.name ?? null,
    display_name: options.name ?? roomId,
    topic: null,
    avatar_url: null,
    room_type: options.roomType ?? RoomType.Default,
    num_joined_members: 2,
    join_rule: options.joinRule ?? "Public",
    allowed_room_ids: [],
    world_readable: true,
    guest_can_join: false,
    is_direct: false,
    children_count: options.childrenCount ?? 0,
    membership: options.membership ?? "Joined",
    via: [],
    suggested: false,
  };
}

function space(
  roomId: string,
  name: string,
  childrenCount = 1,
): SpaceBranchRoom {
  return room(roomId, {
    name,
    roomType: RoomType.Space,
    childrenCount,
  });
}

function snapshot(
  branchId: string,
  rooms: SpaceBranchRoom[],
  revision = 0,
  endReached = true,
): SpaceBranchSnapshot {
  return {
    client_id: "alice@example.org",
    branch_id: branchId,
    space_id: branchId,
    revision,
    space: space(branchId, branchId, rooms.length),
    rooms,
    pagination: { Idle: { end_reached: endReached } },
  };
}

function makeApi(
  snapshots: Record<string, SpaceBranchSnapshot>,
){
  const resolveSnapshot = (branchId: string): SpaceBranchSnapshot => {
    const value = snapshots[branchId];
    if (!value) throw new Error(`Missing snapshot for ${branchId}`);
    return value;
  };
  return {
    open: vi.fn<SpaceBranchApi["open"]>(
      async (_clientId, branchId) => resolveSnapshot(branchId),
    ),
    snapshot: vi.fn<SpaceBranchApi["snapshot"]>(
      async (_clientId, branchId) => resolveSnapshot(branchId),
    ),
    paginate: vi.fn<SpaceBranchApi["paginate"]>(
      async (_clientId, branchId) => resolveSnapshot(branchId),
    ),
    reset: vi.fn<SpaceBranchApi["reset"]>(
      async (_clientId, branchId) => resolveSnapshot(branchId),
    ),
    close: vi.fn<SpaceBranchApi["close"]>(async () => undefined),
  };
}

function rows(controller: SpaceContentsController): VisibleSpaceRoomRow[] {
  return controller
    .getSnapshot()
    .items
    .filter((item): item is VisibleSpaceRoomRow => item.kind === "room");
}

function rowByName(
  controller: SpaceContentsController,
  name: string,
  occurrence = 0,
): VisibleSpaceRoomRow {
  const matches = rows(controller).filter(
    (entry) => entry.room.display_name === name,
  );
  const result = matches[occurrence];
  if (!result) throw new Error(`Missing row ${name} at occurrence ${occurrence}`);
  return result;
}

describe("SpaceContentsController", () => {
  it("preserves SDK sibling order and opens a joined subspace once", async () => {
    const rootId = "!engineering:example.org";
    const platformId = "!platform:example.org";
    const api = makeApi({
      [rootId]: snapshot(rootId, [
        room("!general:example.org", { name: "General" }),
        space(platformId, "Platform"),
      ]),
      [platformId]: snapshot(platformId, [
        room("!releases:example.org", { name: "Releases" }),
      ]),
    });
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });

    await controller.open();
    expect(rows(controller).map((entry) => entry.room.display_name)).toEqual([
      "General",
      "Platform",
    ]);

    const platform = rowByName(controller, "Platform");
    const firstExpansion = controller.toggleExpanded(platform);
    await controller.toggleExpanded(platform);
    await controller.toggleExpanded(platform);
    await firstExpansion;

    expect(api.open).toHaveBeenCalledTimes(2);
    expect(api.open).toHaveBeenLastCalledWith(
      "alice@example.org",
      platformId,
    );
    expect(rows(controller).map((entry) => entry.room.display_name)).toEqual([
      "General",
      "Platform",
      "Releases",
    ]);
  });

  it("renders a shared subspace under both valid diamond paths", async () => {
    const rootId = "!engineering:example.org";
    const platformId = "!platform:example.org";
    const communityId = "!community:example.org";
    const sharedId = "!shared:example.org";
    const api = makeApi({
      [rootId]: snapshot(rootId, [
        space(platformId, "Platform"),
        space(communityId, "Community"),
      ]),
      [platformId]: snapshot(platformId, [space(sharedId, "Shared")]),
      [communityId]: snapshot(communityId, [space(sharedId, "Shared")]),
      [sharedId]: snapshot(sharedId, [
        room("!alice-and-bob:example.org", { name: "Alice and Bob" }),
      ]),
    });
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });

    await controller.open();
    await Promise.all([
      controller.expand(rowByName(controller, "Platform")),
      controller.expand(rowByName(controller, "Community")),
    ]);

    const sharedRows = rows(controller).filter(
      (entry) => entry.room.display_name === "Shared",
    );
    expect(sharedRows).toHaveLength(2);
    expect(sharedRows[0]?.key).not.toBe(sharedRows[1]?.key);

    await Promise.all([
      controller.expand(sharedRows[0]!),
      controller.expand(sharedRows[1]!),
    ]);

    expect(api.open).toHaveBeenCalledTimes(4);
    expect(
      rows(controller).filter(
        (entry) => entry.room.display_name === "Alice and Bob",
      ),
    ).toHaveLength(2);
  });

  it("renders a repeated ancestor as non-expandable without another request", async () => {
    const rootId = "!engineering:example.org";
    const platformId = "!platform:example.org";
    const api = makeApi({
      [rootId]: snapshot(rootId, [space(platformId, "Platform")]),
      [platformId]: snapshot(platformId, [
        space(rootId, "Engineering"),
      ]),
    });
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });

    await controller.open();
    await controller.expand(rowByName(controller, "Platform"));

    const repeatedRoot = rowByName(controller, "Engineering");
    expect(repeatedRoot.repeatedAncestor).toBe(true);
    expect(repeatedRoot.expandable).toBe(false);
    await controller.expand(repeatedRoot);
    expect(api.open).toHaveBeenCalledTimes(2);
  });

  it("blocks a self-cycle before opening another branch", async () => {
    const rootId = "!engineering:example.org";
    const api = makeApi({
      [rootId]: snapshot(rootId, [space(rootId, "Engineering")]),
    });
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });

    await controller.open();

    const repeatedRoot = rowByName(controller, "Engineering");
    expect(repeatedRoot.repeatedAncestor).toBe(true);
    expect(repeatedRoot.expandable).toBe(false);
    expect(api.open).toHaveBeenCalledTimes(1);
  });

  it("blocks a three-node back-edge at its path-local ancestor", async () => {
    const rootId = "!engineering:example.org";
    const platformId = "!platform:example.org";
    const runtimeId = "!runtime:example.org";
    const api = makeApi({
      [rootId]: snapshot(rootId, [space(platformId, "Platform")]),
      [platformId]: snapshot(platformId, [space(runtimeId, "Runtime")]),
      [runtimeId]: snapshot(runtimeId, [space(rootId, "Engineering")]),
    });
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });

    await controller.open();
    await controller.expand(rowByName(controller, "Platform"));
    await controller.expand(rowByName(controller, "Runtime"));

    const repeatedRoot = rowByName(controller, "Engineering");
    expect(repeatedRoot.path).toEqual([rootId, platformId, runtimeId, rootId]);
    expect(repeatedRoot.repeatedAncestor).toBe(true);
    expect(repeatedRoot.expandable).toBe(false);
    expect(api.open).toHaveBeenCalledTimes(3);
  });

  it("enforces a visible-depth bound independently of room identity", async () => {
    const rootId = "!engineering:example.org";
    const platformId = "!platform:example.org";
    const runtimeId = "!runtime:example.org";
    const api = makeApi({
      [rootId]: snapshot(rootId, [space(platformId, "Platform")]),
      [platformId]: snapshot(platformId, [space(runtimeId, "Runtime")]),
      [runtimeId]: snapshot(runtimeId, []),
    });
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
      maxDepth: 2,
    });

    await controller.open();
    await controller.expand(rowByName(controller, "Platform"));

    const runtime = rowByName(controller, "Runtime");
    expect(runtime.depthLimited).toBe(true);
    expect(runtime.expandable).toBe(false);
  });

  it("deduplicates pagination and refreshes only newer revisions", async () => {
    const rootId = "!engineering:example.org";
    let resolvePage!: (value: SpaceBranchSnapshot) => void;
    const page = new Promise<SpaceBranchSnapshot>((resolve) => {
      resolvePage = resolve;
    });
    const snapshots = {
      [rootId]: snapshot(
        rootId,
        [room("!general:example.org", { name: "General" })],
        1,
        false,
      ),
    };
    const api = makeApi(snapshots);
    api.paginate.mockReturnValueOnce(page);
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });

    await controller.open();
    const first = controller.paginate(rootId);
    const second = controller.paginate(rootId);
    expect(first).toBe(second);
    expect(api.paginate).toHaveBeenCalledTimes(1);

    resolvePage(snapshot(rootId, snapshots[rootId].rooms, 2));
    await page;
    await first;

    await controller.handleBranchUpdated({
      client_id: "alice@example.org",
      branch_id: rootId,
      revision: 2,
    });
    await controller.handleBranchUpdated({
      client_id: "bob@example.org",
      branch_id: rootId,
      revision: 10,
    });
    expect(api.snapshot).not.toHaveBeenCalled();

    snapshots[rootId] = snapshot(
      rootId,
      [room("!general:example.org", { name: "General updated" })],
      3,
    );
    await controller.handleBranchUpdated({
      client_id: "alice@example.org",
      branch_id: rootId,
      revision: 3,
    });
    expect(api.snapshot).toHaveBeenCalledTimes(1);
    expect(rowByName(controller, "General updated")).toBeDefined();
  });

  it("rehydrates a warm root snapshot after a renderer remount", async () => {
    const rootId = "!engineering:example.org";
    const snapshots = {
      [rootId]: snapshot(rootId, [
        room("!general:example.org", { name: "General" }),
      ]),
    };
    const api = makeApi(snapshots);
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });

    await controller.open();
    snapshots[rootId] = snapshot(
      rootId,
      [room("!general:example.org", { name: "General updated" })],
      1,
    );
    await controller.open();

    expect(api.open).toHaveBeenCalledTimes(1);
    expect(api.snapshot).toHaveBeenCalledTimes(1);
    expect(rowByName(controller, "General updated")).toBeDefined();
  });

});
