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
});
