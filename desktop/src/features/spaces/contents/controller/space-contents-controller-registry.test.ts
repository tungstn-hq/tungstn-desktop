// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import * as auth from "@/core/bridge/auth";
import { useClientStore } from "@/stores/client-store";
import type { SpaceBranchSnapshot } from "@/core/types";
import { RoomType } from "@/core/types";
import type { SpaceBranchApi } from "./space-contents-controller";
import {
  clearSpaceContentsControllerRegistryForTest,
  retireSpaceContentsForClient,
  getSpaceContentsController,
  releaseSpaceContentsController,
  retainSpaceContentsController,
} from "./space-contents-controller-registry";

function snapshot(spaceId: string): SpaceBranchSnapshot {
  const space = {
    room_id: spaceId,
    canonical_alias: null,
    name: "Engineering",
    display_name: "Engineering",
    topic: null,
    avatar_url: null,
    room_type: RoomType.Space,
    num_joined_members: 2,
    join_rule: "Public" as const,
    allowed_room_ids: [],
    world_readable: true,
    guest_can_join: false,
    is_direct: false,
    children_count: 0,
    membership: "Joined" as const,
    via: [],
    suggested: false,
  };
  return {
    client_id: "alice@example.org",
    branch_id: spaceId,
    space_id: spaceId,
    revision: 0,
    space,
    rooms: [],
    pagination: { Idle: { end_reached: true } },
  };
}

function api() {
  return {
    open: vi.fn<SpaceBranchApi["open"]>(),
    snapshot: vi.fn<SpaceBranchApi["snapshot"]>(),
    paginate: vi.fn<SpaceBranchApi["paginate"]>(),
    reset: vi.fn<SpaceBranchApi["reset"]>(),
    close: vi.fn<SpaceBranchApi["close"]>(async () => undefined),
  } satisfies SpaceBranchApi;
}

afterEach(() => {
  clearSpaceContentsControllerRegistryForTest();
  vi.restoreAllMocks();
});

describe("space contents controller registry", () => {
  it("keeps one controller warm while navigating into a room and back", () => {
    const branchApi = api();
    const options = {
      clientId: "alice@example.org",
      rootSpaceId: "!engineering:example.org",
      api: branchApi,
    };
    const first = getSpaceContentsController(options);
    retainSpaceContentsController(first);
    releaseSpaceContentsController(first);

    const restored = getSpaceContentsController(options);

    expect(restored).toBe(first);
    expect(branchApi.close).not.toHaveBeenCalled();
  });

  it("discards hidden Contents on logout without closing branches in a same-ID replacement", async () => {
    const branchApi = api();
    const rootSpaceId = "!engineering:example.org";
    const options = { clientId: "alice@example.org", rootSpaceId, api: branchApi };
    branchApi.open.mockResolvedValue(snapshot(rootSpaceId));
    const cached = getSpaceContentsController(options);
    retainSpaceContentsController(cached);
    await cached.open();
    releaseSpaceContentsController(cached);
    expect(cached.getSnapshot().root).not.toBeNull();

    retireSpaceContentsForClient("bob@example.org");
    expect(getSpaceContentsController(options)).toBe(cached);
    // Neither the signed-in account being removed nor its Contents is visible.
    useClientStore.setState({ clientIds: [options.clientId, "bob@example.org"], activeClientId: "bob@example.org" });
    vi.spyOn(auth, "logout").mockResolvedValueOnce({
      client_id: options.clientId, user_id: "@alice:example.org", device_id: "FIRST",
      automatic_restore_blocked: true, local_credentials: "complete", local_store: "complete",
      server_revocation: "revoked",
    });
    await useClientStore.getState().logout(options.clientId);
    expect(cached.getSnapshot().root).toBeNull();
    vi.spyOn(auth, "loginPassword").mockResolvedValueOnce({
      Success: { client_id: options.clientId },
    });
    await useClientStore.getState().login("https://example.org", "alice", "secret");
    expect(useClientStore.getState().activeClientId).toBe(options.clientId);
    const replacement = getSpaceContentsController(options);
    expect(replacement.getSnapshot().root).toBeNull();
    await replacement.open();
    await cached.open();
    await cached.reset(rootSpaceId);
    expect(branchApi.open).toHaveBeenCalledTimes(2);
    expect(branchApi.close).not.toHaveBeenCalled();
    expect(branchApi.reset).not.toHaveBeenCalled();
    expect(branchApi.snapshot).not.toHaveBeenCalled();
  });

  it("can open a new root while every existing cached controller is retained", async () => {
    const branchApi = api();
    const clientId = "alice@example.org";
    const retain = (rootSpaceId: string) => {
      const controller = getSpaceContentsController({ clientId, rootSpaceId, api: branchApi });
      retainSpaceContentsController(controller);
      return controller;
    };
    const retained = Array.from({ length: 6 }, (_, i) => retain(`!retained${i}:example.org`));
    const nextId = "!next:example.org";
    branchApi.open.mockResolvedValue(snapshot(nextId));
    const next = retain(nextId);
    await next.open();
    expect(next.getSnapshot().root?.room_id).toBe(nextId);
    releaseSpaceContentsController(retained[0]!);
    expect(getSpaceContentsController({ clientId, rootSpaceId: nextId, api: branchApi })).toBe(next);
  });

  it("keeps a shared branch open until the last cached root for that account is evicted", async () => {
    const alice = "alice@example.org";
    const bob = "bob@example.org";
    const shared = "!studio:example.org";
    const atlas = "!atlas:example.org";
    const design = "!design:example.org";
    const branchApi = api();
    const openBranches = new Map<string, SpaceBranchSnapshot>();
    const key = (clientId: string, branchId: string) => JSON.stringify([clientId, branchId]);
    branchApi.open.mockImplementation(async (clientId, branchId) => {
      const value = { ...snapshot(branchId), client_id: clientId };
      if (branchId === atlas || branchId === design) value.rooms = [snapshot(shared).space];
      openBranches.set(key(clientId, branchId), value);
      return value;
    });
    branchApi.close.mockImplementation(async (clientId, branchId) => {
      openBranches.delete(key(clientId, branchId));
    });
    branchApi.snapshot.mockImplementation(async (clientId, branchId) => {
      const value = openBranches.get(key(clientId, branchId));
      if (!value) throw new Error("Branch is closed");
      return value;
    });

    const retain = (clientId: string, rootSpaceId: string) => {
      const controller = getSpaceContentsController({ clientId, rootSpaceId, api: branchApi });
      retainSpaceContentsController(controller);
      return controller;
    };
    const openWithStudio = async (rootId: string) => {
      const controller = retain(alice, rootId);
      await controller.open();
      const studio = controller.getSnapshot().items[0];
      if (studio?.kind !== "room") throw new Error("Expected Studio");
      await controller.expand(studio);
      return controller;
    };
    const first = await openWithStudio(atlas);
    releaseSpaceContentsController(first);
    const second = await openWithStudio(design);
    releaseSpaceContentsController(second);
    await retain(bob, shared).open();
    for (let index = 0; index < 4; index += 1) retain(alice, `!other${index}:example.org`);

    expect(branchApi.close.mock.calls).toEqual([[alice, atlas]]);
    const reopened = retain(alice, design);
    expect(reopened).toBe(second);
    await reopened.open();
    expect(branchApi.snapshot).toHaveBeenCalledWith(alice, shared);
    expect(reopened.getSnapshot().items.some((item) => item.kind === "branchStatus" && item.error)).toBe(false);

    releaseSpaceContentsController(reopened);
    retain(alice, "!last:example.org");
    expect(branchApi.close.mock.calls).toEqual([[alice, atlas], [alice, design], [alice, shared]]);
    expect(openBranches.has(key(bob, shared))).toBe(true);
  });

  it("isolates warm controllers by client and root across account switches", () => {
    const branchApi = api();
    const aliceEngineering = getSpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: "!engineering:example.org",
      api: branchApi,
    });
    const aliceCommunity = getSpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: "!community:example.org",
      api: branchApi,
    });
    const bobEngineering = getSpaceContentsController({
      clientId: "bob@example.org",
      rootSpaceId: "!engineering:example.org",
      api: branchApi,
    });

    expect(aliceEngineering).not.toBe(aliceCommunity);
    expect(aliceEngineering).not.toBe(bobEngineering);
    expect(aliceCommunity).not.toBe(bobEngineering);
  });
});
