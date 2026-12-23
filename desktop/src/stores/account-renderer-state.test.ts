// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAccountRendererState,
  reconcileAccountRendererState,
} from "./account-renderer-state";
import { useClientStore } from "./client-store";
import { useNavigationMemoryStore } from "./navigation-memory-store";
import { useRoomOrderStore } from "./room-order-store";
import { useNavigationStore } from "@/features/navigation/navigation-store";
import {
  soundboardAudioEngine,
  useSoundboardAudioPreferenceStore,
  useSoundboardStore,
} from "@/features/soundboard/retirement-access";
import { useRemoteParticipantAudioPreferenceStore } from "@/features/voice/audio-preference-access";
import { useTrustedVoiceFocusStore } from "@/features/voice/trusted-focus-access";
import {
  approveRemoteAnimatedImageForSession,
  clearRemoteAnimatedImageCache,
  isRemoteAnimatedImageSessionApproved,
  loadRemoteAnimatedImageForClient,
  retainCachedRemoteAnimatedImage,
} from "@/features/timeline/model/remote-animated-image-cache";
import {
  clearGifCategoryCache,
  fetchGifCategories,
  readCachedGifCategories,
} from "@/features/timeline/components/composer/gif-picker-search";
import { useTrustedRemoteGifOriginsStore } from "@/features/timeline/trusted-remote-gif-origins-access";
import {
  recoverySavedStoragePrefix,
  securitySetupStoragePrefix,
} from "@/features/verification/setup/setup-progress";

const fetchGifSearchMock = vi.hoisted(() => vi.fn());

vi.mock("@/core/bridge/media", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/core/bridge/media")>();
  return {
    ...actual,
    fetchGifSearch: fetchGifSearchMock,
  };
});

function seedAllAccountStores(clientId: string, roomId: string, remotePeer: string) {
  const destination = { kind: "room" as const, roomId, context: { spaceId: null, otherRooms: false } };
  useNavigationStore.setState((state) => ({
    entries: [...state.entries, { clientId, destination }],
    cursor: state.entries.length,
    views: { ...state.views, [clientId]: destination },
  }));
  localStorage.setItem(
    "tungstn-navigation-v1",
    JSON.stringify({ version: 1, views: useNavigationStore.getState().views }),
  );
  localStorage.setItem(`tungstn-position:${JSON.stringify([clientId, roomId])}`, "42");
  useNavigationMemoryStore.setState((state) => ({
    lastRoomByScope: { ...state.lastRoomByScope, [`${clientId}:!space:example`]: roomId },
  }));
  useRoomOrderStore.setState((state) => ({
    orderBySpace: { ...state.orderBySpace, [`${clientId}:!space:example`]: [roomId] },
    spaceOrderByAccount: { ...state.spaceOrderByAccount, [clientId]: ["!space:example"] },
    spaceOrder: [],
  }));
  useRemoteParticipantAudioPreferenceStore.setState((state) => ({
    preferencesByAccount: {
      ...state.preferencesByAccount,
      [clientId]: { [remotePeer]: { volumePercent: 50, muted: false } },
    },
    capturePreferencesByAccount: {
      ...state.capturePreferencesByAccount,
      [clientId]: { [remotePeer]: { volumePercent: 35, muted: true } },
    },
  }));
  useTrustedVoiceFocusStore.getState().trustOrigin(
    clientId,
    `https://focus-${clientId.replace(/[^a-z0-9]/gi, "-")}.example.org`,
  );
  useTrustedRemoteGifOriginsStore.getState().trustOrigin(
    clientId,
    `https://gif-${clientId.replace(/[^a-z0-9]/gi, "-")}.example.org`,
  );
  localStorage.setItem(`${recoverySavedStoragePrefix}${clientId}`, "key-1");
  localStorage.setItem(`${securitySetupStoragePrefix}${clientId}`, "setup-1");
}

describe("clearAccountRendererState and hard-invalidation edge cases", () => {
  const flushRendererStorage = vi.fn();

  beforeEach(() => {
    localStorage.clear();
    flushRendererStorage.mockReset();
    (window as unknown as { electronAPI?: Partial<Window["electronAPI"]> }).electronAPI = {
      flushRendererStorage,
    };
    useNavigationStore.setState({ entries: [], cursor: -1, views: {}, clientId: null, destination: { kind: "inbox" }, pending: null, notice: null });
    useNavigationMemoryStore.setState({ lastRoomByScope: {} });
    useRoomOrderStore.setState({ orderBySpace: {}, spaceOrderByAccount: {}, spaceOrder: [] });
    useRemoteParticipantAudioPreferenceStore.setState({
      preferencesByAccount: {},
      capturePreferencesByAccount: {},
    });
    useTrustedVoiceFocusStore.setState({ originsByAccount: {} });
    useTrustedRemoteGifOriginsStore.setState({ originsByAccount: {} });
    clearGifCategoryCache();
    clearRemoteAnimatedImageCache();
    useSoundboardAudioPreferenceStore.setState({
      masterVolume: 100,
      isMuted: false,
      mutedSendersByAccount: {},
    });
    useSoundboardStore.getState().reset();
    soundboardAudioEngine.clearCache();
    useClientStore.setState({
      clientIds: [],
      activeClientId: null,
      isLoggedIn: false,
      isRestoring: false,
      restoreNeedsRetry: false,
      myProfile: null,
      pendingSecuritySetup: null,
      homeserverInfo: null,
      isLoading: false,
      error: null,
      logoutNotices: [],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    delete (window as unknown as { electronAPI?: Partial<Window["electronAPI"]> }).electronAPI;
  });

  it("wipes all 8 localStorage stores for a retired account while preserving another active account", () => {
    seedAllAccountStores("alice@example.org", "!secret-alice:example.org", "@voice-peer:example.org");
    seedAllAccountStores("bob@example.org", "!bob-room:example.org", "@bob-peer:example.org");
    localStorage.setItem("tungstn.active_client_id", "alice@example.org");
    localStorage.setItem("emoji-mart.frequently", JSON.stringify({ "room-secret": 5, smile: 2 }));
    localStorage.setItem("emoji-mart.last", JSON.stringify("room-secret"));

    clearAccountRendererState(["alice@example.org"], false);

    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)!;
      const value = localStorage.getItem(key) ?? "";
      expect(`${key}=${value}`).not.toContain("alice@example.org");
      expect(`${key}=${value}`).not.toContain("!secret-alice:example.org");
      expect(`${key}=${value}`).not.toContain("@voice-peer:example.org");
      expect(`${key}=${value}`).not.toContain("room-secret");
    }
    expect(localStorage.getItem("emoji-mart.frequently")).toBe(JSON.stringify({ smile: 2 }));
    expect(localStorage.getItem("emoji-mart.last")).toBeNull();
    expect(localStorage.getItem(`tungstn-position:${JSON.stringify(["bob@example.org", "!bob-room:example.org"])}`)).toBe("42");
    expect(useNavigationStore.getState().views).toEqual({
      "bob@example.org": { kind: "room", roomId: "!bob-room:example.org", context: { spaceId: null, otherRooms: false } },
    });
    expect(useRemoteParticipantAudioPreferenceStore.getState().preferencesByAccount).toHaveProperty("bob@example.org");
    expect(useRemoteParticipantAudioPreferenceStore.getState().capturePreferencesByAccount["alice@example.org"]).toBeUndefined();
    expect(useRemoteParticipantAudioPreferenceStore.getState().capturePreferencesByAccount).toHaveProperty("bob@example.org");
    expect(useTrustedVoiceFocusStore.getState().originsByAccount["alice@example.org"]).toBeUndefined();
    expect(useTrustedVoiceFocusStore.getState().originsByAccount["bob@example.org"]).toEqual([
      "https://focus-bob-example-org.example.org",
    ]);
    expect(useTrustedRemoteGifOriginsStore.getState().originsByAccount["alice@example.org"]).toBeUndefined();
    expect(useTrustedRemoteGifOriginsStore.getState().originsByAccount["bob@example.org"]).toEqual([
      "https://gif-bob-example-org.example.org",
    ]);
    expect(flushRendererStorage).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("passes clearAll=true when hard SessionInvalidated retires an account not in clientIds and no accounts remain", () => {
    seedAllAccountStores("orphan@example.org", "!orphan-room:example.org", "@peer:example.org");
    localStorage.setItem("unrelated-key", "stale");

    useClientStore.getState().applySessionInvalidated("orphan@example.org", false, "Session revoked");

    expect(localStorage.length).toBe(0);
    expect(flushRendererStorage).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("continues cleaning remaining stores and flushes Electron storage when localStorage throws", () => {
    seedAllAccountStores("alice@example.org", "!alice-room:example.org", "@peer:example.org");
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("Storage denied");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("Storage denied");
    });

    expect(() => clearAccountRendererState(["alice@example.org"], false)).not.toThrow();
    expect(useNavigationMemoryStore.getState().lastRoomByScope).toEqual({});
    expect(useRoomOrderStore.getState().spaceOrderByAccount).toEqual({});
    expect(useRemoteParticipantAudioPreferenceStore.getState().preferencesByAccount).toEqual({});
    expect(useRemoteParticipantAudioPreferenceStore.getState().capturePreferencesByAccount).toEqual({});
    expect(flushRendererStorage).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("reconciles retired accounts that only hold capture-audio preferences", () => {
    useRemoteParticipantAudioPreferenceStore.setState({
      preferencesByAccount: {},
      capturePreferencesByAccount: {
        "retired@example.org": { "@peer:example.org": { volumePercent: 25, muted: true } },
        "active@example.org": { "@peer:example.org": { volumePercent: 60, muted: false } },
      },
    });

    reconcileAccountRendererState(new Set(["active@example.org"]));

    expect(
      useRemoteParticipantAudioPreferenceStore.getState().capturePreferencesByAccount,
    ).toEqual({
      "active@example.org": { "@peer:example.org": { volumePercent: 60, muted: false } },
    });
  });

  it("wipes retired account soundboard store, muted senders, and Tier-2 audio cache while preserving active accounts", async () => {
    const clearByPrefixSpy = vi.spyOn(soundboardAudioEngine, "clearCacheByPrefix");
    const clearAllSpy = vi.spyOn(soundboardAudioEngine, "clearCache");

    useSoundboardAudioPreferenceStore
      .getState()
      .setSenderMuted("alice@example.org", "@peer:example.org", true);
    useSoundboardAudioPreferenceStore
      .getState()
      .setSenderMuted("bob@example.org", "@other:example.org", true);

    useSoundboardStore.setState({
      accountStateByClient: {
        "alice@example.org": {
          vault_status: "ready",
          default_vault_room_id: "!alice-vault:example.org",
          vault_room_ids: ["!alice-vault:example.org"],
          missing_vault_room_ids: [],
          personal_packs: [],
          subscribed_packs: [],
          subscribed_refs: [],
          preferences: {
            version: 1,
            favorites: [],
            default_entrance: null,
            room_entrances: {},
          },
        },
        "bob@example.org": {
          vault_status: "ready",
          default_vault_room_id: "!bob-vault:example.org",
          vault_room_ids: ["!bob-vault:example.org"],
          missing_vault_room_ids: [],
          personal_packs: [],
          subscribed_packs: [],
          subscribed_refs: [],
          preferences: {
            version: 1,
            favorites: [],
            default_entrance: null,
            room_entrances: {},
          },
        },
      },
      roomStateByKey: {
        "alice@example.org::!room-a:example.org": {
          room_id: "!room-a:example.org",
          is_encrypted_room: false,
          can_edit: true,
          can_edit_policy: true,
          packs: [],
          parent_space_packs: [],
          policy: {
            version: 1,
            enabled: true,
            allow_external_sounds: true,
            play_power_level: 0,
          },
        },
        "bob@example.org::!room-b:example.org": {
          room_id: "!room-b:example.org",
          is_encrypted_room: false,
          can_edit: true,
          can_edit_policy: true,
          packs: [],
          parent_space_packs: [],
          policy: {
            version: 1,
            enabled: true,
            allow_external_sounds: true,
            play_power_level: 0,
          },
        },
      },
    });

    clearAccountRendererState(["alice@example.org"], false);

    expect(clearByPrefixSpy).toHaveBeenCalledWith("alice@example.org::");
    expect(useSoundboardStore.getState().accountStateByClient["alice@example.org"]).toBeUndefined();
    expect(useSoundboardStore.getState().roomStateByKey["alice@example.org::!room-a:example.org"]).toBeUndefined();
    expect(useSoundboardStore.getState().accountStateByClient["bob@example.org"]).toBeDefined();
    expect(useSoundboardStore.getState().roomStateByKey["bob@example.org::!room-b:example.org"]).toBeDefined();
    expect(useSoundboardAudioPreferenceStore.getState().mutedSendersByAccount).toEqual({
      "bob@example.org": { "@other:example.org": true },
    });

    clearAccountRendererState(["bob@example.org"], true);

    expect(clearAllSpy).toHaveBeenCalled();
    expect(useSoundboardStore.getState().accountStateByClient).toEqual({});
    expect(useSoundboardStore.getState().roomStateByKey).toEqual({});
    expect(useSoundboardAudioPreferenceStore.getState().mutedSendersByAccount).toEqual({});
  });

  it("reconciles retired accounts holding only trusted remote GIF origins and wipes remote animated image cache scoped per account", async () => {
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL");
    const gifUrl = "https://cdn.example.org/dance.gif";
    const aliceLoaded = await loadRemoteAnimatedImageForClient("alice@example.org", gifUrl, {
      loader: async () => ({
        ok: true,
        bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
        mimeType: "image/gif",
      }),
    });
    const bobLoaded = await loadRemoteAnimatedImageForClient("bob@example.org", gifUrl, {
      loader: async () => ({
        ok: true,
        bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
        mimeType: "image/gif",
      }),
    });
    expect(aliceLoaded.ok && bobLoaded.ok).toBe(true);
    if (!aliceLoaded.ok || !bobLoaded.ok) return;
    approveRemoteAnimatedImageForSession("alice@example.org", gifUrl);
    approveRemoteAnimatedImageForSession("bob@example.org", gifUrl);

    useTrustedRemoteGifOriginsStore.getState().trustOrigin("alice@example.org", "https://alice-gif.example.org");
    useTrustedRemoteGifOriginsStore.getState().trustOrigin("bob@example.org", "https://bob-gif.example.org");
    fetchGifSearchMock.mockResolvedValue({
      outcome: "response",
      status: 200,
      body: JSON.stringify({
        tags: [{ name: "Wave", searchterm: "wave", image: "https://tenor.test/wave.gif" }],
      }),
    });
    await fetchGifCategories("https://tenor.test", "alice@example.org", false);
    await fetchGifCategories("https://tenor.test", "bob@example.org", false);

    reconcileAccountRendererState(new Set(["bob@example.org"]));

    expect(readCachedGifCategories("https://tenor.test", "alice@example.org", false)).toBeNull();
    expect(readCachedGifCategories("https://tenor.test", "bob@example.org", false)).toHaveLength(1);
    fetchGifSearchMock.mockReset();

    expect(useTrustedRemoteGifOriginsStore.getState().originsByAccount).toEqual({
      "bob@example.org": ["https://bob-gif.example.org"],
    });
    expect(revokeSpy).toHaveBeenCalledWith(aliceLoaded.handle.objectUrl);
    expect(revokeSpy).not.toHaveBeenCalledWith(bobLoaded.handle.objectUrl);
    expect(retainCachedRemoteAnimatedImage("alice@example.org", gifUrl)).toBeNull();
    expect(isRemoteAnimatedImageSessionApproved("alice@example.org", gifUrl)).toBe(false);

    const bobRetained = retainCachedRemoteAnimatedImage("bob@example.org", gifUrl);
    expect(bobRetained?.objectUrl).toBe(bobLoaded.handle.objectUrl);
    expect(isRemoteAnimatedImageSessionApproved("bob@example.org", gifUrl)).toBe(true);
    bobRetained?.release();
    bobLoaded.handle.release();

    clearAccountRendererState(["bob@example.org"], true);
    expect(revokeSpy).toHaveBeenCalledWith(bobLoaded.handle.objectUrl);
    expect(retainCachedRemoteAnimatedImage("bob@example.org", gifUrl)).toBeNull();
    expect(isRemoteAnimatedImageSessionApproved("bob@example.org", gifUrl)).toBe(false);
    expect(readCachedGifCategories("https://tenor.test", "bob@example.org", false)).toBeNull();
  });

  it("wipes remaining localStorage state during startup reconciliation when zero accounts remain", () => {
    seedAllAccountStores("alice@example.org", "!secret:example.org", "@peer:example.org");
    localStorage.setItem("tungstn-position:malformed", "123");

    reconcileAccountRendererState(new Set());

    expect(localStorage.length).toBe(0);
    expect(useNavigationStore.getState().views).toEqual({});
    expect(useNavigationMemoryStore.getState().lastRoomByScope).toEqual({});
    expect(useRoomOrderStore.getState().orderBySpace).toEqual({});
  });
});
