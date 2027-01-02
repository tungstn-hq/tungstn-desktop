// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EmoticonUsage,
  type AccountEmoticonState,
  type Emoticon,
  type EmoticonPack,
  type GlobalEmoticonPack,
  type RoomEmoticonState,
} from "@/core/types";
import { notifyEmoticonPacksChanged } from "./emoticons";
import {
  MAX_INACTIVE_ROOM_ENTRIES,
  clearEmoticonPacksForClient,
  invalidateEmoticonPacksForClient,
  invalidateEmoticonsForChange,
  invalidateSpaceEmoticons,
  registerRoomEmoticonConsumer,
  resetEmoticonPacksCache,
  roomEmoticonKey,
  useEmoticonPacksStore,
} from "./emoticon-packs-store";
import {
  useEffectiveEmoticonPacks,
  type LoadedEmoticonPacks,
} from "./use-custom-emoji-entries";

const roomBridgeMocks = vi.hoisted(() => ({
  getRoomEmoticonState: vi.fn(),
}));

const profileBridgeMocks = vi.hoisted(() => ({
  getAccountEmoticonState: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => roomBridgeMocks);
vi.mock("@/core/bridge/profile", () => profileBridgeMocks);

function makeEmoticon(shortcode: string, url: string): Emoticon {
  return {
    shortcode,
    url,
    display_name: shortcode,
    body: null,
    usage: EmoticonUsage.Emoji,
    image: {
      key: shortcode,
      url,
      display_name: shortcode,
      body: null,
    },
    emoji_id: null,
    pack_ref: null,
    sha256: null,
    mime: null,
    width: null,
    height: null,
    repair_url: null,
    repair_mirrors: [],
    local_url: null,
    has_local_verified_copy: false,
    last_fetch_failed_at: null,
    last_validated_at: null,
    last_validated_url: null,
    last_request_opened_at: null,
    last_request_claimed_at: null,
    last_repair_published_at: null,
    bad_candidate_urls: [],
    bad_publishers: [],
    missing_sidecar: false,
  };
}

function makePack(
  stateKey: string,
  name: string,
  emoticons: Emoticon[],
): EmoticonPack {
  return {
    id: stateKey,
    state_key: stateKey,
    name,
    avatar_url: null,
    usage: EmoticonUsage.Emoji,
    emoticons,
    image_pack: {
      id: stateKey,
      state_key: stateKey,
      display_name: name,
      avatar_url: null,
      usage: EmoticonUsage.Emoji,
      images: emoticons.map((item) => item.image),
    },
  };
}

function makeGlobalPack(roomId: string, pack: EmoticonPack): GlobalEmoticonPack {
  return {
    room_id: roomId,
    room_name: roomId,
    pack_state_key: pack.state_key,
    pack,
  };
}

function makeRoomState(
  packs: EmoticonPack[],
  parentSpacePacks?: GlobalEmoticonPack[],
): RoomEmoticonState {
  const base: RoomEmoticonState = {
    can_edit: false,
    can_repair: false,
    emoji_meta: [],
    emoji_repairs: [],
    image_packs: packs.map((pack) => pack.image_pack),
    missing_sidecars: [],
    orphaned_meta: [],
    packs,
    repair_requests: [],
  };
  if (parentSpacePacks !== undefined) {
    base.parent_space_packs = parentSpacePacks;
  }
  return base;
}

describe("useEffectiveEmoticonPacks", () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: LoadedEmoticonPacks | null;

  function Harness({
    clientId,
    roomId,
  }: {
    clientId?: string;
    roomId?: string | null;
  }) {
    latest = useEffectiveEmoticonPacks({ clientId, roomId });
    return null;
  }

  beforeEach(() => {
    vi.resetAllMocks();
    resetEmoticonPacksCache();
    latest = null;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    resetEmoticonPacksCache();
  });

  it("enforces Room > Space > Account precedence and deduplicates favorited space packs", async () => {
    const roomPack = makePack("room-pack", "Room Pack", [
      makeEmoticon("shared", "mxc://room/shared"),
      makeEmoticon("room_only", "mxc://room/only"),
    ]);
    const closeSpacePack = makePack("space-pack", "Close Space", [
      makeEmoticon("shared", "mxc://close-space/shared"),
      makeEmoticon("space_dup", "mxc://close-space/dup"),
    ]);
    const farSpacePack = makePack("far-pack", "Far Space", [
      makeEmoticon("space_dup", "mxc://far-space/dup"),
      makeEmoticon("far_only", "mxc://far-space/only"),
    ]);
    const ownedAccountPack = makePack("owned-pack", "Personal Pack", [
      makeEmoticon("shared", "mxc://owned/shared"),
      makeEmoticon("far_only", "mxc://owned/far"),
      makeEmoticon("owned_only", "mxc://owned/only"),
    ]);
    const globalOtherPack = makePack("global-pack", "Global Pack", [
      makeEmoticon("global_only", "mxc://global/only"),
    ]);

    roomBridgeMocks.getRoomEmoticonState.mockResolvedValue(
      makeRoomState(
        [roomPack],
        [
          makeGlobalPack("!close:example.org", closeSpacePack),
          // Same (room_id, state_key) repeated should only appear once.
          makeGlobalPack("!close:example.org", closeSpacePack),
          makeGlobalPack("!far:example.org", farSpacePack),
        ],
      ),
    );
    const accountState: AccountEmoticonState = {
      can_create_pack: true,
      emoji_meta: [],
      emoji_repairs: [],
      owned_image_packs: [ownedAccountPack.image_pack],
      owned_packs: [ownedAccountPack],
      room_references: [],
      global_packs: [
        // Globally favorited parent space pack must be deduped against parent_space_packs.
        makeGlobalPack("!close:example.org", closeSpacePack),
        makeGlobalPack("!other:example.org", globalOtherPack),
      ],
    };
    profileBridgeMocks.getAccountEmoticonState.mockResolvedValue(accountState);

    await act(async () => {
      root.render(
        createElement(Harness, { clientId: "client-1", roomId: "!room:example.org" }),
      );
      await Promise.resolve();
    });

    expect(latest?.roomPacks.map((pack) => pack.state_key)).toEqual(["room-pack"]);
    expect(latest?.spacePacks.map((pack) => pack.state_key)).toEqual([
      "space-pack",
      "far-pack",
    ]);
    expect(latest?.accountPacks.map((pack) => pack.state_key)).toEqual([
      "owned-pack",
      "global-pack",
    ]);

    const byShortcode = new Map(
      latest?.emojiEntries.map((entry) => [entry.emoticon.shortcode, entry]),
    );
    expect(byShortcode.get("shared")?.source).toBe("room");
    expect(byShortcode.get("shared")?.emoticon.url).toBe("mxc://room/shared");
    expect(byShortcode.get("space_dup")?.source).toBe("space");
    expect(byShortcode.get("space_dup")?.emoticon.url).toBe("mxc://close-space/dup");
    expect(byShortcode.get("far_only")?.source).toBe("space");
    expect(byShortcode.get("far_only")?.emoticon.url).toBe("mxc://far-space/only");
    expect(byShortcode.get("owned_only")?.source).toBe("account");
    expect(byShortcode.get("global_only")?.source).toBe("account");
  });

  it("handles missing parent_space_packs and refreshes on notifyEmoticonPacksChanged", async () => {
    roomBridgeMocks.getRoomEmoticonState
      .mockResolvedValueOnce(makeRoomState([makePack("old", "Old", [makeEmoticon("wave", "mxc://old/wave")])]))
      .mockResolvedValueOnce(
        makeRoomState(
          [makePack("new", "New", [makeEmoticon("wave", "mxc://new/wave")])],
          [makeGlobalPack("!space:example.org", makePack("sp", "Space", [makeEmoticon("star", "mxc://sp/star")]))],
        ),
      );
    profileBridgeMocks.getAccountEmoticonState.mockResolvedValue({
      owned_packs: [],
      global_packs: [],
    });

    await act(async () => {
      root.render(
        createElement(Harness, { clientId: "client-1", roomId: "!room:example.org" }),
      );
      await Promise.resolve();
    });

    expect(latest?.spacePacks).toEqual([]);
    expect(latest?.emojiEntries.map((e) => e.emoticon.shortcode)).toEqual(["wave"]);

    await act(async () => {
      notifyEmoticonPacksChanged();
      await Promise.resolve();
    });

    expect(roomBridgeMocks.getRoomEmoticonState).toHaveBeenCalledTimes(2);
    expect(latest?.spacePacks.map((p) => p.state_key)).toEqual(["sp"]);
    expect(latest?.emojiEntries.map((e) => `${e.source}:${e.emoticon.shortcode}`)).toEqual([
      "room:wave",
      "space:star",
    ]);
  });

  it("coalesces overlapping refreshes while a fetch is in flight and carries sourceRoomId", async () => {
    let resolveFirstRoom!: (value: RoomEmoticonState) => void;
    let resolveSecondRoom!: (value: RoomEmoticonState) => void;
    roomBridgeMocks.getRoomEmoticonState
      .mockImplementationOnce(() => new Promise<RoomEmoticonState>((resolve) => {
        resolveFirstRoom = resolve;
      }))
      .mockImplementationOnce(() => new Promise<RoomEmoticonState>((resolve) => {
        resolveSecondRoom = resolve;
      }));
    profileBridgeMocks.getAccountEmoticonState.mockResolvedValue({
      owned_packs: [],
      global_packs: [],
    });

    await act(async () => {
      root.render(
        createElement(Harness, { clientId: "client-1", roomId: "!room:example.org" }),
      );
    });
    expect(roomBridgeMocks.getRoomEmoticonState).toHaveBeenCalledTimes(1);

    // Burst of 3 revisions while the first call is still in flight -> only 1 follow-up call.
    await act(async () => {
      notifyEmoticonPacksChanged();
      notifyEmoticonPacksChanged();
      notifyEmoticonPacksChanged();
    });
    expect(roomBridgeMocks.getRoomEmoticonState).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirstRoom(makeRoomState([]));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(roomBridgeMocks.getRoomEmoticonState).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveSecondRoom(
        makeRoomState(
          [],
          [makeGlobalPack("!ancestor:example.org", makePack("default", "Default", [makeEmoticon("star", "mxc://anc/star")]))],
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(latest?.emojiEntries[0]?.sourceRoomId).toBe("!ancestor:example.org");
  });

  it("uses localOnly on hot path, caches account packs across room switches, and does not refetch on room re-renders", async () => {
    const packA = makePack("pack-a", "Pack A", [makeEmoticon("alpha", "mxc://a/alpha")]);
    const packB = makePack("pack-b", "Pack B", [makeEmoticon("beta", "mxc://b/beta")]);
    roomBridgeMocks.getRoomEmoticonState.mockImplementation(
      async (_clientId: string, roomId: string) =>
        makeRoomState(roomId === "!room-a:example.org" ? [packA] : [packB]),
    );
    profileBridgeMocks.getAccountEmoticonState.mockResolvedValue({
      owned_packs: [makePack("mine", "Mine", [makeEmoticon("me", "mxc://me/me")])],
      global_packs: [],
      room_references: [],
    });

    await act(async () => {
      root.render(createElement(Harness, { clientId: "client-1", roomId: "!room-a:example.org" }));
      await Promise.resolve();
    });
    expect(roomBridgeMocks.getRoomEmoticonState).toHaveBeenCalledWith(
      "client-1",
      "!room-a:example.org",
      { localOnly: true },
    );
    expect(profileBridgeMocks.getAccountEmoticonState).toHaveBeenCalledTimes(1);

    // Re-rendering the same room (e.g., on RoomListEntryUpdated message ticks) makes zero IPC calls.
    await act(async () => {
      root.render(createElement(Harness, { clientId: "client-1", roomId: "!room-a:example.org" }));
      await Promise.resolve();
    });
    expect(roomBridgeMocks.getRoomEmoticonState).toHaveBeenCalledTimes(1);
    expect(profileBridgeMocks.getAccountEmoticonState).toHaveBeenCalledTimes(1);

    // Switching to room B fetches room B local-only and reuses cached account packs.
    await act(async () => {
      root.render(createElement(Harness, { clientId: "client-1", roomId: "!room-b:example.org" }));
      await Promise.resolve();
    });
    expect(roomBridgeMocks.getRoomEmoticonState).toHaveBeenCalledTimes(2);
    expect(roomBridgeMocks.getRoomEmoticonState).toHaveBeenLastCalledWith(
      "client-1",
      "!room-b:example.org",
      { localOnly: true },
    );
    expect(profileBridgeMocks.getAccountEmoticonState).toHaveBeenCalledTimes(1);

    // Returning to room A hits both room and account caches -> zero IPC calls.
    await act(async () => {
      root.render(createElement(Harness, { clientId: "client-1", roomId: "!room-a:example.org" }));
      await Promise.resolve();
    });
    expect(roomBridgeMocks.getRoomEmoticonState).toHaveBeenCalledTimes(2);
    expect(profileBridgeMocks.getAccountEmoticonState).toHaveBeenCalledTimes(1);
    expect(latest?.roomPacks.map((p) => p.state_key)).toEqual(["pack-a"]);
  });

  it("invalidates selectively on room, space, subscribed-pack, space-topology, and resync events", async () => {
    const spacePack = makePack("space-p", "Space Pack", [makeEmoticon("sp", "mxc://sp/1")]);
    roomBridgeMocks.getRoomEmoticonState.mockImplementation(
      async (_clientId: string, roomId: string) => {
        if (roomId === "!room-in-space:example.org") {
          return makeRoomState([], [makeGlobalPack("!space-1:example.org", spacePack)]);
        }
        return makeRoomState([]);
      },
    );
    profileBridgeMocks.getAccountEmoticonState.mockResolvedValue({
      owned_packs: [],
      global_packs: [],
      room_references: [{ room_id: "!subscribed-room:example.org", pack_state_key: "sub" }],
    });

    const store = useEmoticonPacksStore.getState();
    await store.ensureRoomLoaded("client-1", "!room-in-space:example.org", { localOnly: true });
    await store.ensureRoomLoaded("client-1", "!room-other:example.org", { localOnly: true });
    await store.ensureRoomLoaded("client-1", "!subscribed-room:example.org", { localOnly: true });
    await store.ensureAccountLoaded("client-1");

    // 1. Room-only EmoticonsChanged invalidates only that room, leaving others + account cached.
    invalidateEmoticonsForChange("client-1", "!room-other:example.org");
    expect(useEmoticonPacksStore.getState().roomEntries[roomEmoticonKey("client-1", "!room-other:example.org")]).toBeUndefined();
    expect(useEmoticonPacksStore.getState().roomEntries[roomEmoticonKey("client-1", "!room-in-space:example.org")]).toBeDefined();
    expect(useEmoticonPacksStore.getState().accountEntries["client-1"]).toBeDefined();

    // Re-populate !room-other so we can test space invalidation isolation.
    await store.ensureRoomLoaded("client-1", "!room-other:example.org", { localOnly: true });

    // 2. Space EmoticonsChanged invalidates rooms referencing that space (via parent_space_packs or spaceChildRoomIds).
    invalidateEmoticonsForChange("client-1", "!space-1:example.org");
    expect(useEmoticonPacksStore.getState().roomEntries[roomEmoticonKey("client-1", "!room-in-space:example.org")]).toBeUndefined();
    expect(useEmoticonPacksStore.getState().roomEntries[roomEmoticonKey("client-1", "!room-other:example.org")]).toBeDefined();
    expect(useEmoticonPacksStore.getState().accountEntries["client-1"]).toBeDefined();

    // 3. Subscribed pack room EmoticonsChanged invalidates both that room and the account cache.
    invalidateEmoticonsForChange("client-1", "!subscribed-room:example.org");
    expect(useEmoticonPacksStore.getState().roomEntries[roomEmoticonKey("client-1", "!subscribed-room:example.org")]).toBeUndefined();
    expect(useEmoticonPacksStore.getState().accountEntries["client-1"]).toBeUndefined();

    // 4. Space topology change (SpaceChildrenChanged / SpaceAdded / SpaceRemoved) invalidates cached rooms for client.
    await store.ensureAccountLoaded("client-1");
    invalidateSpaceEmoticons("client-1", "!space-1:example.org");
    expect(useEmoticonPacksStore.getState().roomEntries[roomEmoticonKey("client-1", "!room-other:example.org")]).toBeUndefined();
    expect(useEmoticonPacksStore.getState().accountEntries["client-1"]).toBeDefined();

    // 5. ResyncNeeded invalidates both cached rooms and account for the client.
    await store.ensureRoomLoaded("client-1", "!room-other:example.org", { localOnly: true });
    invalidateEmoticonPacksForClient("client-1");
    expect(useEmoticonPacksStore.getState().roomEntries[roomEmoticonKey("client-1", "!room-other:example.org")]).toBeUndefined();
    expect(useEmoticonPacksStore.getState().accountEntries["client-1"]).toBeUndefined();
  });

  it("does not poison room or account emoticon caches on transient IPC failure and retries cleanly", async () => {
    const goodPack = makePack("ok", "OK", [makeEmoticon("smile", "mxc://ok/smile")]);
    roomBridgeMocks.getRoomEmoticonState
      .mockRejectedValueOnce(new Error("transient room IPC failure"))
      .mockResolvedValueOnce(makeRoomState([goodPack]))
      .mockRejectedValueOnce(new Error("transient refresh failure"));
    profileBridgeMocks.getAccountEmoticonState
      .mockRejectedValueOnce(new Error("transient account IPC failure"))
      .mockResolvedValueOnce({ owned_packs: [goodPack], global_packs: [] })
      .mockRejectedValueOnce(new Error("transient account refresh failure"));

    const store = useEmoticonPacksStore.getState();

    // Initial failure must leave entries unloaded so next attempt retries.
    await store.ensureRoomLoaded("client-1", "!retry:example.org", { localOnly: true });
    await store.ensureAccountLoaded("client-1");
    expect(useEmoticonPacksStore.getState().roomEntries[roomEmoticonKey("client-1", "!retry:example.org")]).toBeUndefined();
    expect(useEmoticonPacksStore.getState().accountEntries["client-1"]).toBeUndefined();

    // Retry succeeds and populates cache.
    await store.ensureRoomLoaded("client-1", "!retry:example.org", { localOnly: true });
    await store.ensureAccountLoaded("client-1");
    expect(useEmoticonPacksStore.getState().roomEntries[roomEmoticonKey("client-1", "!retry:example.org")]?.packs).toHaveLength(1);
    expect(useEmoticonPacksStore.getState().accountEntries["client-1"]?.ownedPacks).toHaveLength(1);

    // Forced refresh failure preserves previously loaded packs and marks stale for retry.
    await store.ensureRoomLoaded("client-1", "!retry:example.org", { localOnly: true, force: true });
    await store.ensureAccountLoaded("client-1", { force: true });
    expect(useEmoticonPacksStore.getState().roomEntries[roomEmoticonKey("client-1", "!retry:example.org")]?.packs).toHaveLength(1);
    expect(useEmoticonPacksStore.getState().roomEntries[roomEmoticonKey("client-1", "!retry:example.org")]?.stale).toBe(true);
    expect(useEmoticonPacksStore.getState().accountEntries["client-1"]?.ownedPacks).toHaveLength(1);
    expect(useEmoticonPacksStore.getState().accountEntries["client-1"]?.stale).toBe(true);
  });

  it("caps inactive room emoticon entries with LRU eviction without evicting subscribed rooms", async () => {
    roomBridgeMocks.getRoomEmoticonState.mockResolvedValue(makeRoomState([]));
    const releaseActive = registerRoomEmoticonConsumer("client-1", "!active:example.org");

    try {
      const store = useEmoticonPacksStore.getState();
      await store.ensureRoomLoaded("client-1", "!active:example.org", { localOnly: true });

      for (let i = 0; i < MAX_INACTIVE_ROOM_ENTRIES; i += 1) {
        await store.ensureRoomLoaded("client-1", `!inactive-${i}:example.org`, { localOnly: true });
      }

      // Touch !inactive-0 via cache hit so !inactive-1 becomes the oldest inactive entry.
      await store.ensureRoomLoaded("client-1", "!inactive-0:example.org", { localOnly: true });

      await store.ensureRoomLoaded("client-1", "!overflow-1:example.org", { localOnly: true });
      await store.ensureRoomLoaded("client-1", "!overflow-2:example.org", { localOnly: true });

      const roomEntries = useEmoticonPacksStore.getState().roomEntries;
      expect(Object.keys(roomEntries)).toHaveLength(MAX_INACTIVE_ROOM_ENTRIES + 1);
      expect(roomEntries[roomEmoticonKey("client-1", "!active:example.org")]).toBeDefined();
      expect(roomEntries[roomEmoticonKey("client-1", "!inactive-0:example.org")]).toBeDefined();
      expect(roomEntries[roomEmoticonKey("client-1", "!inactive-1:example.org")]).toBeUndefined();
      expect(roomEntries[roomEmoticonKey("client-1", "!inactive-2:example.org")]).toBeUndefined();
      expect(roomEntries[roomEmoticonKey("client-1", "!overflow-2:example.org")]).toBeDefined();
    } finally {
      releaseActive();
    }
  });

  it("deduplicates parent space packs across rooms in spacePacksByKey and prunes unreferenced space packs on eviction and clearClient", async () => {
    const sharedSpacePack = makePack("shared-space-pack", "Shared Space", [
      makeEmoticon("party", "mxc://space/party"),
    ]);
    const evictedSpacePack = makePack("evicted-space-pack", "Evicted Space", [
      makeEmoticon("old", "mxc://evicted/old"),
    ]);
    const client2SpacePack = makePack("c2-space-pack", "Client 2 Space", [
      makeEmoticon("wave", "mxc://c2/wave"),
    ]);

    roomBridgeMocks.getRoomEmoticonState.mockImplementation(
      async (clientId: string, roomId: string) => {
        if (clientId === "client-2") {
          return makeRoomState([], [makeGlobalPack("!space-c2:example.org", client2SpacePack)]);
        }
        if (roomId === "!evicted-room:example.org") {
          return makeRoomState([], [makeGlobalPack("!space-evicted:example.org", evictedSpacePack)]);
        }
        if (roomId === "!room-1:example.org" || roomId === "!room-2:example.org") {
          return makeRoomState([], [makeGlobalPack("!space-shared:example.org", sharedSpacePack)]);
        }
        return makeRoomState([]);
      },
    );
    profileBridgeMocks.getAccountEmoticonState.mockResolvedValue({
      owned_packs: [],
      global_packs: [],
      room_references: [],
    });

    const store = useEmoticonPacksStore.getState();
    await store.ensureRoomLoaded("client-1", "!evicted-room:example.org", { localOnly: true });
    await store.ensureRoomLoaded("client-1", "!room-1:example.org", { localOnly: true });
    await store.ensureRoomLoaded("client-1", "!room-2:example.org", { localOnly: true });
    await store.ensureRoomLoaded("client-2", "!room-c2:example.org", { localOnly: true });

    const stateAfterLoads = useEmoticonPacksStore.getState();
    const room1Entry = stateAfterLoads.roomEntries[roomEmoticonKey("client-1", "!room-1:example.org")];
    const room2Entry = stateAfterLoads.roomEntries[roomEmoticonKey("client-1", "!room-2:example.org")];
    expect(room1Entry?.parentSpaceIds).toEqual(["!space-shared:example.org"]);
    expect(room2Entry?.parentSpaceIds).toEqual(["!space-shared:example.org"]);
    expect("parentSpacePacks" in (room1Entry ?? {})).toBe(false);
    expect("parentSpacePacks" in (room2Entry ?? {})).toBe(false);

    const sharedSpaceKey = roomEmoticonKey("client-1", "!space-shared:example.org");
    const evictedSpaceKey = roomEmoticonKey("client-1", "!space-evicted:example.org");
    const client2SpaceKey = roomEmoticonKey("client-2", "!space-c2:example.org");
    expect(stateAfterLoads.spacePacksByKey[sharedSpaceKey]).toHaveLength(1);
    expect(stateAfterLoads.spacePacksByKey[evictedSpaceKey]).toHaveLength(1);
    expect(stateAfterLoads.spacePacksByKey[client2SpaceKey]).toHaveLength(1);

    // Hook resolves shared space packs identically for both rooms.
    await act(async () => {
      root.render(createElement(Harness, { clientId: "client-1", roomId: "!room-1:example.org" }));
      await Promise.resolve();
    });
    expect(latest?.spacePacks.map((p) => p.state_key)).toEqual(["shared-space-pack"]);
    await act(async () => {
      root.render(createElement(Harness, { clientId: "client-1", roomId: "!room-2:example.org" }));
      await Promise.resolve();
    });
    expect(latest?.spacePacks.map((p) => p.state_key)).toEqual(["shared-space-pack"]);

    // Fill inactive rooms to trigger LRU eviction of only !evicted-room -> !space-evicted is pruned automatically.
    await act(async () => {
      root.render(null);
    });
    await store.ensureRoomLoaded("client-2", "!room-c2:example.org", { localOnly: true });
    for (let i = 0; i < MAX_INACTIVE_ROOM_ENTRIES - 3; i += 1) {
      await store.ensureRoomLoaded("client-1", `!filler-${i}:example.org`, { localOnly: true });
    }
    const stateAfterEviction = useEmoticonPacksStore.getState();
    expect(
      stateAfterEviction.roomEntries[roomEmoticonKey("client-1", "!evicted-room:example.org")],
    ).toBeUndefined();
    expect(stateAfterEviction.spacePacksByKey[evictedSpaceKey]).toBeUndefined();
    expect(stateAfterEviction.spacePacksByKey[sharedSpaceKey]).toHaveLength(1);
    expect(stateAfterEviction.spacePacksByKey[client2SpaceKey]).toHaveLength(1);

    // clearClient removes only client-1's space packs while keeping client-2 intact.
    clearEmoticonPacksForClient("client-1");
    expect(useEmoticonPacksStore.getState().spacePacksByKey[sharedSpaceKey]).toBeUndefined();
    expect(useEmoticonPacksStore.getState().spacePacksByKey[client2SpaceKey]).toHaveLength(1);
  });
});
