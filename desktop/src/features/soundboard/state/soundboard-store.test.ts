import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";
import type { StateStorage } from "zustand/middleware";
import type {
  AccountSoundboardState,
  RoomSoundboardPolicy,
  RoomSoundboardState,
  SoundboardItem,
  SoundboardPack,
  SoundboardPickerCatalog,
} from "@/core/types";
import type { VoiceSession, VoiceState } from "@/features/voice";
import type {
  SoundboardRemoteTriggerParams,
  SoundboardTriggerResult as EngineSoundboardTriggerResult,
} from "../audio/soundboard-audio-engine";
import { createSoundboardAudioPreferenceStore } from "./soundboard-audio-preferences";
import {
  SOUNDBOARD_TOAST_MAX_DURATION_MS,
  createSoundboardStore,
  soundboardRoomStateKey,
  type ActiveVoiceSoundboardContext,
  type SoundboardBridge,
  type VoipSoundboardPlayedPayload,
} from "./soundboard-store";
import {
  getActiveVoiceSoundboardContext,
  startSoundboardVoiceLifecycle,
} from "./soundboard-voice-lifecycle";

function createMemoryStorage(): StateStorage {
  const map = new Map<string, string>();
  return {
    getItem: (name) => map.get(name) ?? null,
    setItem: (name, value) => {
      map.set(name, value);
    },
    removeItem: (name) => {
      map.delete(name);
    },
  };
}

function makeItem(overrides: Partial<SoundboardItem> = {}): SoundboardItem {
  return {
    shortcode: "airhorn",
    url: "mxc://example.org/airhorn",
    body: "Air Horn",
    emoji: "📣",
    emoji_url: null,
    volume: 0.8,
    sha256: "base64:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
    mimetype: "audio/ogg",
    size: 4096,
    duration_ms: 2400,
    has_encrypted_file: false,
    ...overrides,
  };
}

function makePack(overrides: Partial<SoundboardPack> = {}): SoundboardPack {
  return {
    room_id: "!room:example.org",
    pack_key: "default",
    scope: "room",
    display_name: "Room Pack",
    avatar_url: null,
    attribution: null,
    can_edit: true,
    raw_content_bytes: 512,
    sounds: [makeItem()],
    ...overrides,
  };
}

function makePolicy(
  overrides: Partial<RoomSoundboardPolicy> = {},
): RoomSoundboardPolicy {
  return {
    version: 1,
    enabled: true,
    allow_external_sounds: true,
    play_power_level: 0,
    ...overrides,
  };
}

function makeAccountState(
  overrides: Partial<AccountSoundboardState> = {},
): AccountSoundboardState {
  return {
    vault_status: "ready",
    default_vault_room_id: "!vault:example.org",
    vault_room_ids: ["!vault:example.org"],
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
    ...overrides,
  };
}

function makeRoomState(
  overrides: Partial<RoomSoundboardState> = {},
): RoomSoundboardState {
  return {
    room_id: "!room:example.org",
    is_encrypted_room: false,
    can_edit: true,
    can_edit_policy: true,
    packs: [],
    parent_space_packs: [],
    policy: makePolicy(),
    ...overrides,
  };
}

function makePickerCatalog(
  overrides: Partial<SoundboardPickerCatalog> = {},
): SoundboardPickerCatalog {
  return {
    room_id: "!room:example.org",
    sections: [],
    ...overrides,
  };
}

function makeMockBridge(): SoundboardBridge {
  return {
    readSoundboardAudioBytes: vi.fn(async () => new ArrayBuffer(0)),
    getAccountSoundboardState: vi.fn(async () => makeAccountState()),
    getSoundboardPickerCatalog: vi.fn(async (_c, roomId) =>
      makePickerCatalog({ room_id: roomId }),
    ),
    createPersonalSoundboardPack: vi.fn(async () => makeAccountState()),
    updatePersonalSoundboardPack: vi.fn(async () => makeAccountState()),
    deletePersonalSoundboardPack: vi.fn(async () => makeAccountState()),
    addPersonalSoundboardSound: vi.fn(async () => makePack({ scope: "personal" })),
    updatePersonalSoundboardSound: vi.fn(async () => makePack({ scope: "personal" })),
    deletePersonalSoundboardSound: vi.fn(async () => makePack({ scope: "personal" })),
    subscribeSoundboardPack: vi.fn(async () => []),
    unsubscribeSoundboardPack: vi.fn(async () => []),
    setSoundboardPreferences: vi.fn(async (_c, prefs) => prefs),
    recreatePersonalSoundboardVault: vi.fn(async () => makeAccountState()),
    sharePersonalSoundboardPack: vi.fn(async (_c, packKey, inviteUserIds) => ({
      room_id: "!shared-pack:example.org",
      pack_key: packKey,
      created_room: true,
      invited_user_ids: inviteUserIds ?? [],
      failed_invites: [],
    })),
    getRoomSoundboardState: vi.fn(async () => makeRoomState()),
    createRoomSoundboardPack: vi.fn(async () => makeRoomState()),
    updateRoomSoundboardPack: vi.fn(async () => makeRoomState()),
    deleteRoomSoundboardPack: vi.fn(async () => makeRoomState()),
    addRoomSoundboardSound: vi.fn(async () => makePack()),
    updateRoomSoundboardSound: vi.fn(async () => makePack()),
    deleteRoomSoundboardSound: vi.fn(async () => makePack()),
    setRoomSoundboardPolicy: vi.fn(async (_c, _r, policy) => policy),
    prefetchSoundboardPack: vi.fn(async (_c, items) => ({ queued: items.length })),
    triggerRoomVoiceSoundboard: vi.fn(async () => ({ play_id: "play-local-1" })),
    stopRoomVoiceSoundboard: vi.fn(async () => ({ ok: true })),
  };
}

function makeMockAudioEngine() {
  return {
    playRemoteTrigger: vi.fn<
      (params: SoundboardRemoteTriggerParams) => Promise<EngineSoundboardTriggerResult>
    >(async () => ({ status: "playing" as const })),
    stopPlay: vi.fn(),
    stopSender: vi.fn(),
    stopAll: vi.fn(),
    clearCache: vi.fn(),
    clearCacheByPrefix: vi.fn(),
    setMasterVolume: vi.fn(),
    setMuted: vi.fn(),
    renderCompatPcm48kStereoI16: vi.fn<
      (
        source: { accountId: string; mxc: string; sha256?: string | null; roomId?: string | null },
        cacheKey: string,
        clipVolume?: number,
      ) => Promise<Uint8Array | null>
    >(async () => null),
  };
}

function makeRemoteEvent(
  overrides: Partial<VoipSoundboardPlayedPayload> = {},
): VoipSoundboardPlayedPayload {
  return {
    session_id: "sess-1",
    room_id: "!room:example.org",
    sender_user_id: "@alice:example.org",
    sender_identity: "@alice:example.org:DEV1",
    play_id: "play-remote-1",
    mxc: "mxc://example.org/airhorn",
    shortcode: "airhorn",
    body: "Wire Horn",
    emoji: "🔔",
    sha256: null,
    volume: 0.5,
    received_at_ms: Date.now(),
    ...overrides,
  };
}

describe("SoundboardStore", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("resolves metadata with precedence room > parent Space > personal > subscribed > sanitized wire fallback", () => {
    const bridge = makeMockBridge();
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());
    const store = createSoundboardStore({ bridge, audioEngine, preferenceStore });

    const sharedMxc = "mxc://example.org/shared";
    store.setState({
      accountStateByClient: {
        "acct-1": makeAccountState({
          personal_packs: [
            makePack({
              room_id: "!vault:example.org",
              pack_key: "personal",
              scope: "personal",
              sounds: [makeItem({ url: sharedMxc, body: "Personal Label", emoji: "🥁", volume: 0.4 })],
            }),
          ],
          subscribed_packs: [
            makePack({
              room_id: "!other:example.org",
              pack_key: "sub",
              scope: "subscribed",
              sounds: [makeItem({ url: "mxc://example.org/sub-only", body: "Sub Label", emoji_url: "mxc://example.org/icon" })],
            }),
          ],
        }),
      },
      roomStateByKey: {
        [soundboardRoomStateKey("acct-1", "!room:example.org")]: makeRoomState({
          packs: [
            makePack({
              sounds: [
                makeItem({
                  url: sharedMxc,
                  body: "Room Label",
                  emoji: "📣",
                  emoji_url: "mxc://example.org/room-emoji",
                  volume: 0.9,
                }),
              ],
            }),
          ],
          parent_space_packs: [
            makePack({
              room_id: "!space:example.org",
              scope: "parent_space",
              sounds: [
                makeItem({ url: sharedMxc, body: "Space Label", volume: 0.6 }),
                makeItem({ url: "mxc://example.org/space-only", body: "Space Only", volume: 0.7 }),
              ],
            }),
          ],
        }),
      },
    });

    const fromRoom = store
      .getState()
      .resolveSoundMetadataFromPacks("acct-1", "!room:example.org", sharedMxc);
    expect(fromRoom.body).toBe("Room Label");
    expect(fromRoom.emoji).toBe("📣");
    expect(fromRoom.emojiUrl).toBe("mxc://example.org/room-emoji");
    expect(fromRoom.volume).toBe(0.9);

    const fromSpace = store
      .getState()
      .resolveSoundMetadataFromPacks("acct-1", "!room:example.org", "mxc://example.org/space-only");
    expect(fromSpace.body).toBe("Space Only");
    expect(fromSpace.volume).toBe(0.7);

    const fromSub = store
      .getState()
      .resolveSoundMetadataFromPacks("acct-1", "!room:example.org", "mxc://example.org/sub-only");
    expect(fromSub.body).toBe("Sub Label");
    expect(fromSub.emojiUrl).toBe("mxc://example.org/icon");

    const fallback = store
      .getState()
      .resolveSoundMetadataFromPacks("acct-1", "!room:example.org", "mxc://example.org/unknown", {
        shortcode: "wow",
        body: "\x00\x07Wire \n Label Exceeding Thirty Two Characters Long!!",
        emoji: "\x01🔥",
        volume: 2.5,
      });
    expect(fallback.body).toBe("Wire  Label Exceeding Thirty Two");
    expect(fallback.emoji).toBe("🔥");
    expect(fallback.emojiUrl).toBeNull();
    expect(fallback.volume).toBe(1.0);
  });

  it("suppresses both playback and avatar toasts while deafened, but keeps avatar toasts when soundboard or sender is muted", () => {
    const bridge = makeMockBridge();
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());
    let nowMs = 50_000;
    const store = createSoundboardStore({
      bridge,
      audioEngine,
      preferenceStore,
      now: () => nowMs,
    });

    const deafenedVoice: ActiveVoiceSoundboardContext = {
      sessionId: "sess-1",
      clientId: "acct-1",
      roomId: "!room:example.org",
      isDeafened: true,
    };

    // Deafened -> zero playback, zero fetches, zero toast.
    store.getState().handleRemotePlayed(makeRemoteEvent(), deafenedVoice);
    expect(audioEngine.playRemoteTrigger).not.toHaveBeenCalled();
    expect(store.getState().activeToasts).toHaveLength(0);

    // Wrong session -> ignored.
    store.getState().handleRemotePlayed(
      makeRemoteEvent({ session_id: "sess-other" }),
      { ...deafenedVoice, isDeafened: false },
    );
    expect(audioEngine.playRemoteTrigger).not.toHaveBeenCalled();
    expect(store.getState().activeToasts).toHaveLength(0);

    // Soundboard muted (not deafened) -> avatar toast STILL appears, shouldSuppress() === true.
    preferenceStore.getState().setMuted(true);
    const activeVoice: ActiveVoiceSoundboardContext = {
      sessionId: "sess-1",
      clientId: "acct-1",
      roomId: "!room:example.org",
      isDeafened: false,
    };
    store.getState().handleRemotePlayed(makeRemoteEvent({ play_id: "play-muted" }), activeVoice);
    expect(store.getState().activeToasts).toHaveLength(1);
    expect(store.getState().activeToasts[0]?.playId).toBe("play-muted");
    expect(audioEngine.playRemoteTrigger).toHaveBeenCalledTimes(1);
    const mutedCall = audioEngine.playRemoteTrigger.mock.calls[0]?.[0];
    expect(mutedCall?.shouldSuppress?.()).toBe(true);

    // Unmute master, mute specific sender -> toast replaces prior toast for same sender, shouldSuppress() === true.
    preferenceStore.getState().setMuted(false);
    preferenceStore.getState().setSenderMuted("acct-1", "@alice:example.org", true);
    store.getState().handleRemotePlayed(
      makeRemoteEvent({ play_id: "play-sender-muted" }),
      activeVoice,
    );
    expect(store.getState().activeToasts.map((t) => t.playId)).toEqual(["play-sender-muted"]);
    const senderMutedCall = audioEngine.playRemoteTrigger.mock.calls[1]?.[0];
    expect(senderMutedCall?.shouldSuppress?.()).toBe(true);

    // Unmute sender -> shouldSuppress() === false and toast auto-expires <= 15_000 ms.
    preferenceStore.getState().setSenderMuted("acct-1", "@alice:example.org", false);
    store.setState({
      roomStateByKey: {
        [soundboardRoomStateKey("acct-1", "!room:example.org")]: makeRoomState({
          packs: [makePack({ sounds: [makeItem({ duration_ms: 25_000 })] })],
        }),
      },
    });
    store.getState().handleRemotePlayed(makeRemoteEvent({ play_id: "play-audible" }), activeVoice);
    const audibleToast = store.getState().activeToasts.find((t) => t.playId === "play-audible")!;
    expect(audibleToast.expiresAtMs - audibleToast.startedAtMs).toBe(
      SOUNDBOARD_TOAST_MAX_DURATION_MS,
    );
    const audibleCall = audioEngine.playRemoteTrigger.mock.calls[2]?.[0];
    expect(audibleCall?.shouldSuppress?.()).toBe(false);

    vi.advanceTimersByTime(SOUNDBOARD_TOAST_MAX_DURATION_MS);
    expect(store.getState().activeToasts).toHaveLength(0);
  });

  it("handles remote stop signals for both single play_id and all_for_sender", () => {
    const bridge = makeMockBridge();
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());
    const store = createSoundboardStore({ bridge, audioEngine, preferenceStore });
    const voice: ActiveVoiceSoundboardContext = {
      sessionId: "sess-1",
      clientId: "acct-1",
      roomId: "!room:example.org",
      isDeafened: false,
    };

    store.getState().handleRemotePlayed(
      makeRemoteEvent({ play_id: "a1", sender_user_id: "@alice:example.org" }),
      voice,
    );
    store.getState().handleRemotePlayed(
      makeRemoteEvent({ play_id: "a2", sender_user_id: "@alice:example.org" }),
      voice,
    );
    store.getState().handleRemotePlayed(
      makeRemoteEvent({ play_id: "b1", sender_user_id: "@bob:example.org" }),
      voice,
    );
    // Subsequent playback for Alice replaces a1 with a2 without cutting off Bob's b1.
    expect(store.getState().activeToasts.map((t) => t.playId)).toEqual(["a2", "b1"]);

    store.getState().handleRemoteStopped(
      {
        session_id: "sess-1",
        room_id: "!room:example.org",
        sender_user_id: "@alice:example.org",
        play_id: "a1",
        all_for_sender: false,
      },
      voice,
    );
    expect(audioEngine.stopPlay).toHaveBeenCalledWith("a1");
    expect(store.getState().activeToasts.map((t) => t.playId)).toEqual(["a2", "b1"]);

    store.getState().handleRemoteStopped(
      {
        session_id: "sess-1",
        room_id: "!room:example.org",
        sender_user_id: "@alice:example.org",
        play_id: null,
        all_for_sender: true,
      },
      voice,
    );
    expect(audioEngine.stopSender).toHaveBeenCalledWith("@alice:example.org");
    expect(store.getState().activeToasts.map((t) => t.playId)).toEqual(["b1"]);

    store.getState().handleRemoteStopped(
      {
        session_id: "sess-1",
        room_id: "!room:example.org",
        sender_user_id: "@bob:example.org",
        play_id: "b1",
        all_for_sender: false,
      },
      voice,
    );
    expect(audioEngine.stopPlay).toHaveBeenCalledWith("b1");
    expect(store.getState().activeToasts).toEqual([]);
  });

  it("triggers sound with local self-echo, replaces prior local toast, guards out-of-order triggers, and stops cleanly", async () => {
    const bridge = makeMockBridge();
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());
    const nowMs = 100_000;
    const voice: ActiveVoiceSoundboardContext = {
      sessionId: "sess-1",
      clientId: "acct-1",
      roomId: "!room:example.org",
      isDeafened: false,
      localUserId: "@me:example.org",
      localParticipantIdentity: "@me:example.org:DEV",
    };
    const store = createSoundboardStore({
      bridge,
      audioEngine,
      preferenceStore,
      getActiveVoiceContext: () => voice,
      now: () => nowMs,
    });

    const result = await store.getState().triggerSound({
      clientId: "acct-1",
      roomId: "!room:example.org",
      mxc: "mxc://example.org/airhorn",
      shortcode: "airhorn",
      body: "Air Horn",
      emoji: "📣",
      sha256: "base64:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
      volume: 0.75,
    });
    expect(result).toEqual({ play_id: "play-local-1" });
    expect(store.getState().activeToasts).toHaveLength(1);
    expect(store.getState().activeToasts[0]?.isLocal).toBe(true);
    expect(audioEngine.playRemoteTrigger).toHaveBeenCalledTimes(1);
    expect(audioEngine.playRemoteTrigger.mock.calls[0]?.[0]?.cacheKey).toBe(
      "acct-1::mxc://example.org/airhorn::base64:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=::!room:example.org",
    );

    // Another user plays a sound, then local user immediately retriggers -> replaces only local toast.
    store.getState().handleRemotePlayed(
      makeRemoteEvent({ play_id: "bob-1", sender_user_id: "@bob:example.org" }),
      voice,
    );
    vi.mocked(bridge.triggerRoomVoiceSoundboard).mockResolvedValueOnce({
      play_id: "play-local-2",
    });
    await store.getState().triggerSound({
      clientId: "acct-1",
      roomId: "!room:example.org",
      mxc: "mxc://example.org/rimshot",
      shortcode: "rimshot",
    });
    expect(store.getState().activeToasts.map((t) => t.playId)).toEqual([
      "bob-1",
      "play-local-2",
    ]);

    store.getState().clearClient("acct-1");
    expect(audioEngine.clearCacheByPrefix).toHaveBeenCalledWith("acct-1::");
    expect(store.getState().activeToasts).toHaveLength(0);

    // Re-trigger to test stopSound.
    await store.getState().triggerSound({
      clientId: "acct-1",
      roomId: "!room:example.org",
      mxc: "mxc://example.org/airhorn",
      shortcode: "airhorn",
    });

    await store.getState().stopSound("acct-1", "!room:example.org", "play-local-1");
    expect(audioEngine.stopPlay).toHaveBeenCalledWith("play-local-1");
    expect(store.getState().activeToasts).toHaveLength(0);
    expect(bridge.stopRoomVoiceSoundboard).toHaveBeenCalledWith(
      "acct-1",
      "!room:example.org",
      "play-local-1",
      null,
    );

    // Out-of-order concurrent local trigger resolutions keep the newer playback and ignore the stale one.
    let resolveSlow!: (value: { play_id: string }) => void;
    let resolveFast!: (value: { play_id: string }) => void;
    vi.mocked(bridge.triggerRoomVoiceSoundboard)
      .mockImplementationOnce(
        () => new Promise((resolve) => { resolveSlow = resolve; }),
      )
      .mockImplementationOnce(
        () => new Promise((resolve) => { resolveFast = resolve; }),
      );
    const slowTrigger = store.getState().triggerSound({
      clientId: "acct-1",
      roomId: "!room:example.org",
      mxc: "mxc://example.org/slow",
      shortcode: "slow",
    });
    const fastTrigger = store.getState().triggerSound({
      clientId: "acct-1",
      roomId: "!room:example.org",
      mxc: "mxc://example.org/fast",
      shortcode: "fast",
    });
    resolveFast({ play_id: "play-fast" });
    await fastTrigger;
    const playCallsAfterFast = audioEngine.playRemoteTrigger.mock.calls.length;
    expect(store.getState().activeToasts.map((t) => t.playId)).toEqual(["play-fast"]);

    resolveSlow({ play_id: "play-slow" });
    await slowTrigger;
    expect(audioEngine.playRemoteTrigger.mock.calls.length).toBe(playCallsAfterFast);
    expect(store.getState().activeToasts.map((t) => t.playId)).toEqual(["play-fast"]);

    // Duplicate playId from the same sender: older trigger's onEnded must not clear the newer toast.
    store.getState().handleRemotePlayed(
      makeRemoteEvent({ play_id: "dup-id", sender_user_id: "@alice:example.org", body: "First" }),
      voice,
    );
    const firstOnEnded =
      audioEngine.playRemoteTrigger.mock.calls[audioEngine.playRemoteTrigger.mock.calls.length - 1]?.[0]?.onEnded;
    store.getState().handleRemotePlayed(
      makeRemoteEvent({ play_id: "dup-id", sender_user_id: "@alice:example.org", body: "Second" }),
      voice,
    );
    firstOnEnded?.();
    expect(
      store.getState().activeToasts.find((t) => t.playId === "dup-id")?.body,
    ).toBe("Second");
  });

  it("drops already-stale remote plays without evicting active toasts or __local__ fallback audio, handles remote stop of __local__, and ignores empty play_id", async () => {
    const bridge = makeMockBridge();
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());
    const nowMs = 200_000;
    let currentVoice: ActiveVoiceSoundboardContext = {
      sessionId: "sess-1",
      clientId: "acct-1",
      roomId: "!room:example.org",
      isDeafened: false,
    };
    const store = createSoundboardStore({
      bridge,
      audioEngine,
      preferenceStore,
      getActiveVoiceContext: () => currentVoice,
      now: () => nowMs,
    });

    // 1. Alice plays a fresh clip, then a stale clip (> 3_000 ms old) arrives -> Alice's active toast stays intact.
    store.getState().handleRemotePlayed(
      makeRemoteEvent({
        play_id: "alice-live",
        sender_user_id: "@alice:example.org",
        received_at_ms: nowMs,
      }),
      currentVoice,
    );
    expect(store.getState().activeToasts.map((t) => t.playId)).toEqual(["alice-live"]);
    const callsBeforeStale = audioEngine.playRemoteTrigger.mock.calls.length;

    store.getState().handleRemotePlayed(
      makeRemoteEvent({
        play_id: "alice-stale",
        sender_user_id: "@alice:example.org",
        received_at_ms: nowMs - 5_000,
      }),
      currentVoice,
    );
    expect(store.getState().activeToasts.map((t) => t.playId)).toEqual(["alice-live"]);
    expect(audioEngine.playRemoteTrigger.mock.calls.length).toBe(callsBeforeStale);

    // 2. Local fallback trigger (localUserId undefined -> "__local__"), then localUserId resolves.
    vi.mocked(bridge.triggerRoomVoiceSoundboard).mockResolvedValueOnce({
      play_id: "local-fb",
    });
    await store.getState().triggerSound({
      clientId: "acct-1",
      roomId: "!room:example.org",
      mxc: "mxc://example.org/airhorn",
      shortcode: "airhorn",
    });
    currentVoice = { ...currentVoice, localUserId: "@me:example.org" };

    // A stale own-second-device event must NOT stop "__local__" or evict "local-fb".
    store.getState().handleRemotePlayed(
      makeRemoteEvent({
        play_id: "dev2-stale",
        sender_user_id: "@me:example.org",
        sender_identity: "@me:example.org:DEV2",
        received_at_ms: nowMs - 5_000,
      }),
      currentVoice,
    );
    expect(audioEngine.stopSender).not.toHaveBeenCalledWith("__local__");
    expect(store.getState().activeToasts.map((t) => t.playId)).toEqual([
      "alice-live",
      "local-fb",
    ]);

    // 3. Remote stop(all_for_sender) from own second device DOES stop "__local__" and clears "local-fb" without touching Alice.
    store.getState().handleRemoteStopped(
      {
        session_id: "sess-1",
        room_id: "!room:example.org",
        sender_user_id: "@me:example.org",
        play_id: null,
        all_for_sender: true,
      },
      currentVoice,
    );
    expect(audioEngine.stopSender).toHaveBeenCalledWith("__local__");
    expect(store.getState().activeToasts.map((t) => t.playId)).toEqual(["alice-live"]);

    // 4. Superseded Rust trigger returning empty play_id must not create a toast or invoke playRemoteTrigger.
    const callsBeforeSuperseded = audioEngine.playRemoteTrigger.mock.calls.length;
    vi.mocked(bridge.triggerRoomVoiceSoundboard).mockResolvedValueOnce({ play_id: "" });
    const superseded = await store.getState().triggerSound({
      clientId: "acct-1",
      roomId: "!room:example.org",
      mxc: "mxc://example.org/superseded",
      shortcode: "superseded",
    });
    expect(superseded).toEqual({ play_id: "" });
    expect(audioEngine.playRemoteTrigger.mock.calls.length).toBe(callsBeforeSuperseded);
    expect(store.getState().activeToasts.map((t) => t.playId)).toEqual(["alice-live"]);
  });

  it("does not play self-echo or create a local toast if user leaves or switches rooms mid-trigger", async () => {
    const bridge = makeMockBridge();
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());

    let liveVoice: ActiveVoiceSoundboardContext | null = {
      sessionId: "sess-1",
      clientId: "acct-1",
      roomId: "!room-a:example.org",
      isDeafened: false,
      localUserId: "@me:example.org",
    };

    let resolveTrigger!: (result: { play_id: string }) => void;
    vi.mocked(bridge.triggerRoomVoiceSoundboard).mockImplementationOnce(
      () => new Promise((resolve) => { resolveTrigger = resolve; }),
    );

    const store = createSoundboardStore({
      bridge,
      audioEngine,
      preferenceStore,
      getActiveVoiceContext: () => liveVoice,
    });

    const pendingLeave = store.getState().triggerSound({
      clientId: "acct-1",
      roomId: "!room-a:example.org",
      mxc: "mxc://example.org/airhorn",
      shortcode: "airhorn",
    });

    // User leaves voice call before IPC finishes.
    liveVoice = null;
    resolveTrigger({ play_id: "play-after-leave" });
    expect(await pendingLeave).toEqual({ play_id: "play-after-leave" });
    expect(store.getState().activeToasts).toHaveLength(0);
    expect(audioEngine.playRemoteTrigger).not.toHaveBeenCalled();

    // User switches to a different voice room before IPC finishes.
    liveVoice = {
      sessionId: "sess-1",
      clientId: "acct-1",
      roomId: "!room-a:example.org",
      isDeafened: false,
      localUserId: "@me:example.org",
    };
    vi.mocked(bridge.triggerRoomVoiceSoundboard).mockImplementationOnce(
      () => new Promise((resolve) => { resolveTrigger = resolve; }),
    );
    const pendingSwitch = store.getState().triggerSound({
      clientId: "acct-1",
      roomId: "!room-a:example.org",
      mxc: "mxc://example.org/airhorn",
      shortcode: "airhorn",
    });
    liveVoice = {
      sessionId: "sess-2",
      clientId: "acct-1",
      roomId: "!room-b:example.org",
      isDeafened: false,
      localUserId: "@me:example.org",
    };
    resolveTrigger({ play_id: "play-after-switch" });
    expect(await pendingSwitch).toEqual({ play_id: "play-after-switch" });
    expect(store.getState().activeToasts).toHaveLength(0);
    expect(audioEngine.playRemoteTrigger).not.toHaveBeenCalled();
  });

  it("blocks prefetch when deafened, muted, volume 0, disabled policy, or deafened mid-load", async () => {
    const bridge = makeMockBridge();
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());

    let liveVoice: ActiveVoiceSoundboardContext | null = {
      sessionId: "sess-1",
      clientId: "acct-1",
      roomId: "!room:example.org",
      isDeafened: true,
    };
    const store = createSoundboardStore({
      bridge,
      audioEngine,
      preferenceStore,
      getActiveVoiceContext: () => liveVoice,
    });

    // Deafened -> zero prefetch calls.
    expect(await store.getState().prefetchForVoiceRoom("acct-1", "!room:example.org")).toEqual({ queued: 0 });
    expect(bridge.prefetchSoundboardPack).not.toHaveBeenCalled();

    // Soundboard muted -> zero prefetch calls.
    liveVoice = { ...liveVoice, isDeafened: false };
    preferenceStore.getState().setMuted(true);
    expect(await store.getState().prefetchForVoiceRoom("acct-1", "!room:example.org")).toEqual({ queued: 0 });
    expect(bridge.prefetchSoundboardPack).not.toHaveBeenCalled();

    // Master volume 0 -> zero prefetch calls.
    preferenceStore.getState().setMuted(false);
    preferenceStore.getState().setMasterVolume(0);
    expect(await store.getState().prefetchForVoiceRoom("acct-1", "!room:example.org")).toEqual({ queued: 0 });
    expect(bridge.prefetchSoundboardPack).not.toHaveBeenCalled();

    // Policy disabled -> zero prefetchSoundboardPack calls.
    preferenceStore.getState().setMasterVolume(100);
    vi.mocked(bridge.getRoomSoundboardState).mockResolvedValueOnce(
      makeRoomState({
        packs: [makePack()],
        policy: makePolicy({ enabled: false }),
      }),
    );
    expect(await store.getState().prefetchForVoiceRoom("acct-1", "!room:example.org")).toEqual({ queued: 0 });
    expect(bridge.prefetchSoundboardPack).not.toHaveBeenCalled();

    // User deafens while loadRoomSoundboardState is in flight -> zero prefetchSoundboardPack calls.
    let resolveRoom!: (state: RoomSoundboardState) => void;
    vi.mocked(bridge.getRoomSoundboardState).mockImplementationOnce(
      () => new Promise((resolve) => { resolveRoom = resolve; }),
    );
    const midLoadPrefetch = store.getState().prefetchForVoiceRoom("acct-1", "!room:example.org");
    liveVoice = { ...liveVoice, isDeafened: true };
    resolveRoom(makeRoomState({ packs: [makePack()], policy: makePolicy({ enabled: true }) }));
    expect(await midLoadPrefetch).toEqual({ queued: 0 });
    expect(bridge.prefetchSoundboardPack).not.toHaveBeenCalled();
  });

  it("prefetches deduplicated room, parent Space, and favorite sounds on voice join", async () => {
    const bridge = makeMockBridge();
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());

    vi.mocked(bridge.getRoomSoundboardState).mockResolvedValueOnce(
      makeRoomState({
        packs: [
          makePack({
            sounds: [
              makeItem({ shortcode: "horn", url: "mxc://example.org/horn", sha256: null }),
            ],
          }),
        ],
        parent_space_packs: [
          makePack({
            room_id: "!space:example.org",
            scope: "parent_space",
            sounds: [
              makeItem({
                shortcode: "horn",
                url: "mxc://example.org/horn",
                sha256: "base64:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
              }),
              makeItem({ shortcode: "drum", url: "mxc://example.org/drum", sha256: null }),
            ],
          }),
        ],
      }),
    );

    vi.mocked(bridge.getAccountSoundboardState).mockResolvedValueOnce(
      makeAccountState({
        personal_packs: [
          makePack({
            room_id: "!vault:example.org",
            pack_key: "memes",
            scope: "personal",
            sounds: [
              makeItem({ shortcode: "fav1", url: "mxc://example.org/fav1", sha256: null }),
              makeItem({ shortcode: "unused", url: "mxc://example.org/unused", sha256: null }),
            ],
          }),
        ],
        preferences: {
          version: 1,
          favorites: [
            { room_id: "!vault:example.org", pack_key: "memes", shortcode: "fav1" },
          ],
          default_entrance: null,
          room_entrances: {},
        },
      }),
    );

    const store = createSoundboardStore({ bridge, audioEngine, preferenceStore });
    const prefetched = await store
      .getState()
      .prefetchForVoiceRoom("acct-1", "!room:example.org");

    expect(prefetched).toEqual({ queued: 3 });
    expect(bridge.prefetchSoundboardPack).toHaveBeenCalledWith("acct-1", [
      {
        mxc: "mxc://example.org/horn",
        sha256: "base64:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
      },
      { mxc: "mxc://example.org/drum", sha256: null },
      { mxc: "mxc://example.org/fav1", sha256: null },
    ]);
  });
});

describe("startSoundboardVoiceLifecycle", () => {
  it("syncs preferences, updates native audio output cache, prefetches on join, and stops audio/toasts on deafen/leave/switch", () => {
    const bridge = makeMockBridge();
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());
    const soundboardStore = createSoundboardStore({ bridge, audioEngine, preferenceStore });
    const updateNativeAudioOutputs = vi.fn();

    const voiceStore = create<Pick<VoiceState, "joinState">>()(() => ({
      joinState: { status: "uninitialized" },
    }));

    const stop = startSoundboardVoiceLifecycle({
      voiceStore: voiceStore as unknown as typeof import("@/features/voice").useVoiceStore,
      soundboardStore,
      preferenceStore,
      audioEngine,
      updateNativeAudioOutputs,
    });

    expect(audioEngine.setMasterVolume).toHaveBeenCalledWith(1);
    expect(audioEngine.setMuted).toHaveBeenCalledWith(false);

    preferenceStore.getState().setMasterVolume(40);
    preferenceStore.getState().setMuted(false);
    expect(audioEngine.setMasterVolume).toHaveBeenLastCalledWith(0.4);
    expect(audioEngine.setMuted).toHaveBeenLastCalledWith(false);

    preferenceStore.getState().setSenderMuted("acct-1", "@spammer:example.org", true);
    expect(audioEngine.stopSender).toHaveBeenCalledWith("@spammer:example.org");

    // Join voice room -> updates native output cache and triggers prefetch.
    const makeSession = (overrides: Partial<VoiceSession> = {}): VoiceSession => ({
      sessionId: "sess-1",
      roomId: "!room-a:example.org",
      clientId: "acct-1",
      liveKitServerUrl: "wss://lk.example.org",
      isMuted: false,
      isDeafened: false,
      isPushToTalkEnabled: false,
      isPushToTalkActive: false,
      isTransmitting: true,
      e2eeRequired: true,
      e2eeEnabled: true,
      e2eeSetup: true,
      e2eeKeyId: null,
      e2eeAuthority: null,
      e2eeVerificationRequired: false,
      e2eeError: null,
      participants: [],
      participantUserIds: {},
      activeSpeakers: [],
      participantMuteStates: {},
      isCameraSharing: false,
      isCameraSharingPending: false,
      isScreenSharing: false,
      isScreenSharingPending: false,
      mediaError: null,
      videoPublications: [],
      videoTracks: [],
      audioTracks: [],
      nativeMedia: {
        session_id: "sess-1",
        lifecycle: "joined",
        generation: 1,
        revision: 1,
        audio: {
          input_device_id: null,
          output_device_id: null,
          microphone_muted: false,
          deafened: false,
          processing: {
            echo_cancellation: true,
            noise_suppression: true,
            automatic_gain_control: true,
          },
        },
        audio_devices: [
          { id: "mic-1", name: "USB Mic", kind: "input" },
          { id: "spk-1", name: "Studio Headphones", kind: "output" },
        ],
        participants: [],
        screen_share: null,
      },
      ...overrides,
    });

    voiceStore.setState({
      joinState: { status: "success", data: makeSession() },
    });

    expect(updateNativeAudioOutputs).toHaveBeenCalledWith([
      { id: "spk-1", name: "Studio Headphones" },
    ]);
    expect(bridge.getRoomSoundboardState).toHaveBeenCalledWith(
      "acct-1",
      "!room-a:example.org",
    );

    // Seed an active toast, then deafen -> stops all audio and clears toasts immediately.
    soundboardStore.getState().handleRemotePlayed(makeRemoteEvent(), {
      sessionId: "sess-1",
      clientId: "acct-1",
      roomId: "!room-a:example.org",
      isDeafened: false,
    });
    expect(soundboardStore.getState().activeToasts).toHaveLength(1);

    voiceStore.setState({
      joinState: {
        status: "success",
        data: makeSession({ isDeafened: true }),
      },
    });
    expect(audioEngine.stopAll).toHaveBeenCalledTimes(1);
    expect(soundboardStore.getState().activeToasts).toHaveLength(0);

    // Switch room -> stops all audio and prefetches for new room.
    voiceStore.setState({
      joinState: {
        status: "success",
        data: makeSession({
          sessionId: "sess-2",
          roomId: "!room-b:example.org",
          isDeafened: false,
        }),
      },
    });
    expect(audioEngine.stopAll).toHaveBeenCalledTimes(2);
    expect(bridge.getRoomSoundboardState).toHaveBeenCalledWith(
      "acct-1",
      "!room-b:example.org",
    );

    // Leave voice -> stops all audio and clears toasts.
    voiceStore.setState({ joinState: { status: "uninitialized" } });
    expect(audioEngine.stopAll).toHaveBeenCalledTimes(3);

    stop();
  });

  it("defers voice-join prefetch while deafened or muted until user un-deafens and un-mutes", async () => {
    const bridge = makeMockBridge();
    vi.mocked(bridge.getRoomSoundboardState).mockResolvedValue(
      makeRoomState({ packs: [makePack()], policy: makePolicy({ enabled: true }) }),
    );
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());
    preferenceStore.getState().setMuted(true);

    const voiceStore = create<Pick<VoiceState, "joinState">>()(() => ({
      joinState: { status: "uninitialized" },
    }));
    const soundboardStore = createSoundboardStore({
      bridge,
      audioEngine,
      preferenceStore,
      getActiveVoiceContext: () =>
        getActiveVoiceSoundboardContext(
          voiceStore as unknown as typeof import("@/features/voice").useVoiceStore,
        ),
    });

    const stop = startSoundboardVoiceLifecycle({
      voiceStore: voiceStore as unknown as typeof import("@/features/voice").useVoiceStore,
      soundboardStore,
      preferenceStore,
      audioEngine,
    });

    const makeActiveSession = (isDeafened: boolean): VoiceSession => ({
      sessionId: "sess-deferred",
      roomId: "!room-def:example.org",
      clientId: "acct-1",
      liveKitServerUrl: "wss://lk.example.org",
      isMuted: false,
      isDeafened,
      isPushToTalkEnabled: false,
      isPushToTalkActive: false,
      isTransmitting: true,
      e2eeRequired: true,
      e2eeEnabled: true,
      e2eeSetup: true,
      e2eeKeyId: null,
      e2eeAuthority: null,
      e2eeVerificationRequired: false,
      e2eeError: null,
      participants: [],
      participantUserIds: {},
      activeSpeakers: [],
      participantMuteStates: {},
      isCameraSharing: false,
      isCameraSharingPending: false,
      isScreenSharing: false,
      isScreenSharingPending: false,
      mediaError: null,
      videoPublications: [],
      videoTracks: [],
      audioTracks: [],
      nativeMedia: {
        session_id: "sess-deferred",
        lifecycle: "joined",
        generation: 1,
        revision: 1,
        audio: {
          input_device_id: null,
          output_device_id: null,
          microphone_muted: false,
          deafened: isDeafened,
          processing: {
            echo_cancellation: true,
            noise_suppression: true,
            automatic_gain_control: true,
          },
        },
        audio_devices: [],
        participants: [],
        screen_share: null,
      },
    });

    // Join while BOTH deafened AND soundboard muted -> zero prefetch.
    voiceStore.setState({
      joinState: { status: "success", data: makeActiveSession(true) },
    });
    expect(bridge.prefetchSoundboardPack).not.toHaveBeenCalled();

    // Un-deafen while still soundboard muted -> still zero prefetch.
    voiceStore.setState({
      joinState: { status: "success", data: makeActiveSession(false) },
    });
    expect(bridge.prefetchSoundboardPack).not.toHaveBeenCalled();

    // Un-mute soundboard -> deferred prefetch fires now!
    preferenceStore.getState().setMuted(false);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(bridge.prefetchSoundboardPack).toHaveBeenCalledTimes(1);

    stop();
  });

  it.each(["closing", "closed", "failed"] as const)(
    "treats nativeMedia.lifecycle=%s as disconnected, stopping audio and clearing toasts",
    (inactiveLifecycle) => {
      const bridge = makeMockBridge();
      const audioEngine = makeMockAudioEngine();
      const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());
      const soundboardStore = createSoundboardStore({ bridge, audioEngine, preferenceStore });
      const voiceStore = create<Pick<VoiceState, "joinState">>()(() => ({
        joinState: { status: "uninitialized" },
      }));

      const stop = startSoundboardVoiceLifecycle({
        voiceStore: voiceStore as unknown as typeof import("@/features/voice").useVoiceStore,
        soundboardStore,
        preferenceStore,
        audioEngine,
      });

      const makeSessionWithLifecycle = (
        lifecycle: "joined" | "closing" | "closed" | "failed",
      ): VoiceSession => ({
        sessionId: "sess-lc",
        roomId: "!room-lc:example.org",
        clientId: "acct-1",
        liveKitServerUrl: "wss://lk.example.org",
        isMuted: false,
        isDeafened: false,
        isPushToTalkEnabled: false,
        isPushToTalkActive: false,
        isTransmitting: true,
        e2eeRequired: true,
        e2eeEnabled: true,
        e2eeSetup: true,
        e2eeKeyId: null,
        e2eeAuthority: null,
        e2eeVerificationRequired: false,
        e2eeError: null,
        participants: [],
        participantUserIds: {},
        activeSpeakers: [],
        participantMuteStates: {},
        isCameraSharing: false,
        isCameraSharingPending: false,
        isScreenSharing: false,
        isScreenSharingPending: false,
        mediaError: null,
        videoPublications: [],
        videoTracks: [],
        audioTracks: [],
        nativeMedia: {
          session_id: "sess-lc",
          lifecycle,
          generation: 1,
          revision: 1,
          audio: {
            input_device_id: null,
            output_device_id: null,
            microphone_muted: false,
            deafened: false,
            processing: {
              echo_cancellation: true,
              noise_suppression: true,
              automatic_gain_control: true,
            },
          },
          audio_devices: [],
          participants: [],
          screen_share: null,
        },
      });

      voiceStore.setState({
        joinState: { status: "success", data: makeSessionWithLifecycle("joined") },
      });
      expect(
        getActiveVoiceSoundboardContext(
          voiceStore as unknown as typeof import("@/features/voice").useVoiceStore,
        ),
      ).not.toBeNull();

      soundboardStore.getState().handleRemotePlayed(
        makeRemoteEvent({ session_id: "sess-lc", room_id: "!room-lc:example.org" }),
        {
          sessionId: "sess-lc",
          clientId: "acct-1",
          roomId: "!room-lc:example.org",
          isDeafened: false,
        },
      );
      expect(soundboardStore.getState().activeToasts).toHaveLength(1);

      voiceStore.setState({
        joinState: {
          status: "success",
          data: makeSessionWithLifecycle(inactiveLifecycle),
        },
      });
      expect(
        getActiveVoiceSoundboardContext(
          voiceStore as unknown as typeof import("@/features/voice").useVoiceStore,
        ),
      ).toBeNull();
      expect(audioEngine.stopAll).toHaveBeenCalledTimes(1);
      expect(soundboardStore.getState().activeToasts).toHaveLength(0);

      stop();
    },
  );
});

describe("SoundboardStore security hardening", () => {
  it("refuses cross-sender toast clobbering when play_id collides with an active toast", () => {
    const bridge = makeMockBridge();
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());
    const store = createSoundboardStore({
      bridge,
      audioEngine,
      preferenceStore,
      now: () => 10_000,
    });
    const activeVoice: ActiveVoiceSoundboardContext = {
      sessionId: "sess-1",
      clientId: "acct-1",
      roomId: "!room:example.org",
      isDeafened: false,
    };

    store.getState().handleRemotePlayed(
      makeRemoteEvent({
        play_id: "play-collide",
        sender_user_id: "@alice:example.org",
        sender_identity: "@alice:example.org:DEV1",
        body: "Alice Horn",
      }),
      activeVoice,
    );
    expect(store.getState().activeToasts).toHaveLength(1);
    expect(store.getState().activeToasts[0]?.senderUserId).toBe("@alice:example.org");
    expect(audioEngine.playRemoteTrigger).toHaveBeenCalledTimes(1);

    // Different sender reusing the same play_id must be ignored completely.
    store.getState().handleRemotePlayed(
      makeRemoteEvent({
        play_id: "play-collide",
        sender_user_id: "@bob:example.org",
        sender_identity: "@bob:example.org:DEV2",
        body: "Bob Spoof",
      }),
      activeVoice,
    );
    expect(store.getState().activeToasts).toHaveLength(1);
    expect(store.getState().activeToasts[0]?.senderUserId).toBe("@alice:example.org");
    expect(store.getState().activeToasts[0]?.body).toBe("Alice Horn");
    expect(audioEngine.playRemoteTrigger).toHaveBeenCalledTimes(1);
  });

  it("does not merge untrusted event.sha256 onto a matched local room pack entry and binds Tier-2 cache key to mxc+sha256", () => {
    const bridge = makeMockBridge();
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());
    const store = createSoundboardStore({ bridge, audioEngine, preferenceStore });

    const roomMxc = "mxc://example.org/room-clip";
    store.setState({
      roomStateByKey: {
        [soundboardRoomStateKey("acct-1", "!room:example.org")]: makeRoomState({
          packs: [
            makePack({
              room_id: "!room:example.org",
              pack_key: "default",
              scope: "room",
              sounds: [makeItem({ url: roomMxc, sha256: null, body: "Local Clip" })],
            }),
          ],
        }),
      },
    });

    store.getState().handleRemotePlayed(
      makeRemoteEvent({
        play_id: "play-local",
        mxc: roomMxc,
        sha256: "base64:UNTRUSTED_WIRE_HASH",
      }),
      {
        sessionId: "sess-1",
        clientId: "acct-1",
        roomId: "!room:example.org",
        isDeafened: false,
      },
    );

    expect(audioEngine.playRemoteTrigger).toHaveBeenCalledWith(
      expect.objectContaining({
        cacheKey: `acct-1::${roomMxc}::::!room:example.org`,
        source: {
          accountId: "acct-1",
          mxc: roomMxc,
          sha256: null,
          roomId: "!room:example.org",
        },
      }),
    );
  });

  it("clears optimistic toasts on playback failure or stale drop, reports local playback errors, and preserves visual toasts when muted", async () => {
    const bridge = makeMockBridge();
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const activeVoice: ActiveVoiceSoundboardContext = {
      sessionId: "sess-1",
      clientId: "acct-1",
      roomId: "!room:example.org",
      isDeafened: false,
      localUserId: "@me:example.org",
      localParticipantIdentity: "@me:example.org:DEV",
    };
    const store = createSoundboardStore({
      bridge,
      audioEngine,
      preferenceStore,
      getActiveVoiceContext: () => activeVoice,
    });

    // 1. Local self-echo passes maxStaleMs: null and clears toast + calls onLocalPlaybackError on rejection.
    const playbackError = new Error("Soundboard audio not found");
    audioEngine.playRemoteTrigger.mockRejectedValueOnce(playbackError);
    const onLocalPlaybackError = vi.fn();
    await store.getState().triggerSound({
      clientId: "acct-1",
      roomId: "!room:example.org",
      mxc: "mxc://example.org/missing",
      shortcode: "missing",
      onLocalPlaybackError,
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(audioEngine.playRemoteTrigger).toHaveBeenCalledWith(
      expect.objectContaining({
        maxStaleMs: null,
        source: {
          accountId: "acct-1",
          mxc: "mxc://example.org/missing",
          sha256: null,
          roomId: "!room:example.org",
        },
      }),
    );
    expect(onLocalPlaybackError).toHaveBeenCalledWith(playbackError);
    expect(store.getState().activeToasts).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalled();

    // 2. Remote stale drop removes the remote toast.
    audioEngine.playRemoteTrigger.mockResolvedValueOnce({ status: "stale" });
    store.getState().handleRemotePlayed(
      makeRemoteEvent({ play_id: "play-stale" }),
      activeVoice,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getState().activeToasts).toHaveLength(0);

    // 3. Remote fetch/decode error removes the remote toast.
    audioEngine.playRemoteTrigger.mockRejectedValueOnce(new Error("decode error"));
    store.getState().handleRemotePlayed(
      makeRemoteEvent({ play_id: "play-error" }),
      activeVoice,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getState().activeToasts).toHaveLength(0);

    // 4. Remote suppressed (muted) preserves the visual avatar toast.
    audioEngine.playRemoteTrigger.mockResolvedValueOnce({ status: "suppressed" });
    store.getState().handleRemotePlayed(
      makeRemoteEvent({ play_id: "play-muted-visual" }),
      activeVoice,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getState().activeToasts.map((t) => t.playId)).toEqual([
      "play-muted-visual",
    ]);
  });

  it("discards in-flight account and room loads that resolve after clearClient", async () => {
    let resolveAccount!: (value: AccountSoundboardState) => void;
    let resolveRoom!: (value: RoomSoundboardState) => void;

    const bridge = makeMockBridge();
    vi.mocked(bridge.getAccountSoundboardState).mockImplementationOnce(
      () => new Promise<AccountSoundboardState>((resolve) => { resolveAccount = resolve; }),
    );
    vi.mocked(bridge.getRoomSoundboardState).mockImplementationOnce(
      () => new Promise<RoomSoundboardState>((resolve) => { resolveRoom = resolve; }),
    );

    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());
    const store = createSoundboardStore({ bridge, audioEngine, preferenceStore });

    const accountPromise = store.getState().loadAccountSoundboardState("acct-1");
    const roomPromise = store.getState().loadRoomSoundboardState("acct-1", "!room:example.org");

    // Account retires while both IPC calls are still in flight.
    store.getState().clearClient("acct-1");

    resolveAccount(makeAccountState());
    resolveRoom(makeRoomState());
    await Promise.all([accountPromise, roomPromise]);

    const state = store.getState();
    expect(state.accountStateByClient["acct-1"]).toBeUndefined();
    expect(state.loadingAccountByClient["acct-1"]).toBeUndefined();
    expect(state.roomStateByKey[soundboardRoomStateKey("acct-1", "!room:example.org")]).toBeUndefined();
    expect(state.loadingRoomByKey[soundboardRoomStateKey("acct-1", "!room:example.org")]).toBeUndefined();
  });

  it("skips strict-E2EE clips during disk prefetch, ignores cross-room encrypted metadata, forwards encryptAudio, and refreshes account state on sharePersonalPack", async () => {
    const bridge = makeMockBridge();
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());

    const encryptedMxc = "mxc://example.org/secret-clip";
    const plainMxc = "mxc://example.org/plain-clip";
    vi.mocked(bridge.getRoomSoundboardState).mockResolvedValueOnce(
      makeRoomState({
        room_id: "!e2ee:example.org",
        is_encrypted_room: true,
        packs: [
          makePack({
            room_id: "!e2ee:example.org",
            sounds: [
              makeItem({ shortcode: "secret", url: encryptedMxc, has_encrypted_file: true }),
              makeItem({ shortcode: "plain", url: plainMxc, sha256: null, has_encrypted_file: false }),
            ],
          }),
        ],
      }),
    );
    vi.mocked(bridge.getAccountSoundboardState).mockResolvedValue(
      makeAccountState({
        subscribed_packs: [
          makePack({
            room_id: "!other-e2ee:example.org",
            scope: "subscribed",
            sounds: [
              makeItem({
                shortcode: "foreign_secret",
                url: "mxc://example.org/foreign-secret",
                body: "Foreign Secret",
                has_encrypted_file: true,
              }),
            ],
          }),
        ],
      }),
    );

    const store = createSoundboardStore({ bridge, audioEngine, preferenceStore });
    await store.getState().prefetchForVoiceRoom("acct-1", "!e2ee:example.org");
    expect(bridge.prefetchSoundboardPack).toHaveBeenCalledWith("acct-1", [
      { mxc: plainMxc, sha256: null },
    ]);

    // Cross-room encrypted item from another pack must NOT match metadata in !e2ee:example.org.
    const foreign = store
      .getState()
      .resolveSoundMetadataFromPacks(
        "acct-1",
        "!e2ee:example.org",
        "mxc://example.org/foreign-secret",
        { shortcode: "wire_fallback", body: "Wire" },
      );
    expect(foreign.matchedItem).toBeNull();
    expect(foreign.body).toBe("Wire");

    // addRoomSound / updateRoomSound forward encryptAudio flag.
    const bytes = [79, 103, 103, 83];
    await store
      .getState()
      .addRoomSound("acct-1", "!e2ee:example.org", "default", "sec", "Secret", bytes, null, null, 1, 500, true);
    expect(bridge.addRoomSoundboardSound).toHaveBeenCalledWith(
      "acct-1",
      "!e2ee:example.org",
      "default",
      "sec",
      "Secret",
      bytes,
      null,
      null,
      1,
      500,
      true,
    );

    await store
      .getState()
      .updateRoomSound("acct-1", "!e2ee:example.org", "default", "sec", "Secret 2", bytes, null, null, null, null, 0.9, 600, false);
    expect(bridge.updateRoomSoundboardSound).toHaveBeenCalledWith(
      "acct-1",
      "!e2ee:example.org",
      "default",
      "sec",
      "Secret 2",
      bytes,
      null,
      null,
      null,
      null,
      0.9,
      600,
      false,
    );

    // sharePersonalPack invokes bridge and refreshes account state.
    vi.mocked(bridge.getAccountSoundboardState).mockClear();
    const shared = await store
      .getState()
      .sharePersonalPack("acct-1", "memes", ["@bob:example.org"]);
    expect(shared.room_id).toBe("!shared-pack:example.org");
    expect(bridge.sharePersonalSoundboardPack).toHaveBeenCalledWith(
      "acct-1",
      "memes",
      ["@bob:example.org"],
    );
    expect(bridge.getAccountSoundboardState).toHaveBeenCalledWith("acct-1");
  });

  it("renders and forwards compat PCM only when legacyCompatFallbackEnabled and hasNonMsc4577Peers are both true", async () => {
    const bridge = makeMockBridge();
    const audioEngine = makeMockAudioEngine();
    audioEngine.renderCompatPcm48kStereoI16.mockResolvedValue(
      new Uint8Array([0, 0, 0, 0]),
    );
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());
    let activeVoice: ActiveVoiceSoundboardContext = {
      sessionId: "sess-compat",
      clientId: "acct-1",
      roomId: "!room:example.org",
      isDeafened: false,
      localUserId: "@me:example.org",
      hasNonMsc4577Peers: false,
    };
    const store = createSoundboardStore({
      bridge,
      audioEngine,
      preferenceStore,
      getActiveVoiceContext: () => activeVoice,
    });

    // 1. Toggle off + legacy peer present -> compat PCM NOT rendered or sent.
    activeVoice = { ...activeVoice, hasNonMsc4577Peers: true };
    await store.getState().triggerSound({
      clientId: "acct-1",
      roomId: "!room:example.org",
      mxc: "mxc://example.org/horn",
      shortcode: "horn",
    });
    expect(audioEngine.renderCompatPcm48kStereoI16).not.toHaveBeenCalled();
    expect(bridge.triggerRoomVoiceSoundboard).toHaveBeenLastCalledWith(
      "acct-1",
      "!room:example.org",
      "mxc://example.org/horn",
      "horn",
      "horn",
      null,
      null,
      1,
    );

    // 2. Toggle on + NO legacy peers -> compat PCM NOT rendered or sent.
    preferenceStore.getState().setLegacyCompatFallbackEnabled(true);
    activeVoice = { ...activeVoice, hasNonMsc4577Peers: false };
    await store.getState().triggerSound({
      clientId: "acct-1",
      roomId: "!room:example.org",
      mxc: "mxc://example.org/horn",
      shortcode: "horn",
    });
    expect(audioEngine.renderCompatPcm48kStereoI16).not.toHaveBeenCalled();

    // 3. Toggle on + legacy peer present -> compat PCM IS rendered and sent as 9th arg.
    activeVoice = { ...activeVoice, hasNonMsc4577Peers: true };
    await store.getState().triggerSound({
      clientId: "acct-1",
      roomId: "!room:example.org",
      mxc: "mxc://example.org/horn",
      shortcode: "horn",
      volume: 0.75,
    });
    expect(audioEngine.renderCompatPcm48kStereoI16).toHaveBeenCalledTimes(1);
    expect(bridge.triggerRoomVoiceSoundboard).toHaveBeenLastCalledWith(
      "acct-1",
      "!room:example.org",
      "mxc://example.org/horn",
      "horn",
      "horn",
      null,
      null,
      0.75,
      "AAAAAA==",
    );

    // 4. If compat PCM render throws, trigger still succeeds cleanly without compat PCM.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    audioEngine.renderCompatPcm48kStereoI16.mockRejectedValueOnce(
      new Error("offline decode failed"),
    );
    await store.getState().triggerSound({
      clientId: "acct-1",
      roomId: "!room:example.org",
      mxc: "mxc://example.org/horn",
      shortcode: "horn",
    });
    expect(warnSpy).toHaveBeenCalled();
    expect(bridge.triggerRoomVoiceSoundboard).toHaveBeenLastCalledWith(
      "acct-1",
      "!room:example.org",
      "mxc://example.org/horn",
      "horn",
      "horn",
      null,
      null,
      1,
    );
  });

  it("deduplicates concurrent loadAccountSoundboardState and loadRoomSoundboardState calls", async () => {
    const bridge = makeMockBridge();
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());

    let resolveAccount!: (value: AccountSoundboardState) => void;
    let resolveRoom!: (value: RoomSoundboardState) => void;
    vi.mocked(bridge.getAccountSoundboardState).mockImplementation(
      () => new Promise<AccountSoundboardState>((resolve) => {
        resolveAccount = resolve;
      }),
    );
    vi.mocked(bridge.getRoomSoundboardState).mockImplementation(
      () => new Promise<RoomSoundboardState>((resolve) => {
        resolveRoom = resolve;
      }),
    );

    const store = createSoundboardStore({ bridge, audioEngine, preferenceStore });
    const a1 = store.getState().loadAccountSoundboardState("acct-1");
    const a2 = store.getState().loadAccountSoundboardState("acct-1");
    const r1 = store.getState().loadRoomSoundboardState("acct-1", "!room:example.org");
    const r2 = store.getState().loadRoomSoundboardState("acct-1", "!room:example.org");

    expect(bridge.getAccountSoundboardState).toHaveBeenCalledTimes(1);
    expect(bridge.getRoomSoundboardState).toHaveBeenCalledTimes(1);

    const acct = makeAccountState();
    const room = makeRoomState();
    resolveAccount(acct);
    resolveRoom(room);

    expect(await a1).toEqual(acct);
    expect(await a2).toEqual(acct);
    expect(await r1).toEqual(room);
    expect(await r2).toEqual(room);
  });

  it("resolves metadata from built-in Tungstn pack and skips built-in MXCs during network prefetch", async () => {
    const bridge = makeMockBridge();
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());

    const builtinMxc = "mxc://builtin.tungstn.invalid/wilhelm_scream";
    const builtinPack = makePack({
      room_id: "!builtin:tungstn.invalid",
      pack_key: "tungstn",
      display_name: "Tungstn",
      can_edit: false,
      scope: "built_in",
      sounds: [
        makeItem({
          shortcode: "wilhelm_scream",
          body: "Wilhelm Scream",
          emoji: "😱",
          url: builtinMxc,
          duration_ms: 1447,
        }),
      ],
    });
    const accountState = makeAccountState({
      builtin_packs: [builtinPack],
      preferences: {
        version: 1,
        favorites: [
          {
            room_id: "!builtin:tungstn.invalid",
            pack_key: "tungstn",
            shortcode: "wilhelm_scream",
          },
        ],
        room_entrances: {},
      },
    });
    const roomState = makeRoomState({ packs: [], parent_space_packs: [] });

    vi.mocked(bridge.getAccountSoundboardState).mockResolvedValue(accountState);
    vi.mocked(bridge.getRoomSoundboardState).mockResolvedValue(roomState);

    const store = createSoundboardStore({ bridge, audioEngine, preferenceStore });
    const prefetched = await store
      .getState()
      .prefetchForVoiceRoom("acct-1", "!room:example.org");

    expect(prefetched).toEqual({ queued: 0 });
    expect(bridge.prefetchSoundboardPack).not.toHaveBeenCalled();

    const metadata = store
      .getState()
      .resolveSoundMetadataFromPacks("acct-1", "!room:example.org", builtinMxc);
    expect(metadata.body).toBe("Wilhelm Scream");
    expect(metadata.emoji).toBe("😱");
    expect(metadata.durationMs).toBe(1447);
  });

  it("loads, deduplicates, force-refreshes without stale overwrite, and cleans up picker catalogs", async () => {
    const bridge = makeMockBridge();
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());

    let resolveFirst!: (value: SoundboardPickerCatalog) => void;
    let resolveSecond!: (value: SoundboardPickerCatalog) => void;
    vi.mocked(bridge.getSoundboardPickerCatalog)
      .mockImplementationOnce(
        () => new Promise<SoundboardPickerCatalog>((resolve) => { resolveFirst = resolve; }),
      )
      .mockImplementationOnce(
        () => new Promise<SoundboardPickerCatalog>((resolve) => { resolveSecond = resolve; }),
      );

    const store = createSoundboardStore({ bridge, audioEngine, preferenceStore });
    const roomKey = soundboardRoomStateKey("acct-1", "!room:example.org");

    // Non-forced concurrent calls deduplicate.
    const p1 = store.getState().loadPickerCatalog("acct-1", "!room:example.org");
    const p2 = store.getState().loadPickerCatalog("acct-1", "!room:example.org");
    expect(bridge.getSoundboardPickerCatalog).toHaveBeenCalledTimes(1);
    expect(store.getState().loadingPickerCatalogByKey[roomKey]).toBe(true);

    // Forced call triggers a fresh IPC fetch while first is still in flight.
    const p3 = store
      .getState()
      .loadPickerCatalog("acct-1", "!room:example.org", { force: true });
    expect(bridge.getSoundboardPickerCatalog).toHaveBeenCalledTimes(2);

    const newerCatalog = makePickerCatalog({
      room_id: "!room:example.org",
      sections: [
        {
          id: "built_in:tungstn",
          kind: "built_in",
          display_name: "Tungstn Fresh",
          avatar_url: null,
          source_id: null,
          room_kind: null,
          is_active_context: false,
          is_encrypted: false,
          rooms: [],
          sounds: [],
        },
      ],
    });
    const staleCatalog = makePickerCatalog({
      room_id: "!room:example.org",
      sections: [
        {
          id: "built_in:tungstn",
          kind: "built_in",
          display_name: "Tungstn Stale",
          avatar_url: null,
          source_id: null,
          room_kind: null,
          is_active_context: false,
          is_encrypted: false,
          rooms: [],
          sounds: [],
        },
      ],
    });

    // Newer forced response lands first; older response landing afterwards must NOT clobber it.
    resolveSecond(newerCatalog);
    expect(await p3).toEqual(newerCatalog);
    expect(store.getState().pickerCatalogByKey[roomKey]).toEqual(newerCatalog);
    expect(store.getState().loadingPickerCatalogByKey[roomKey]).toBe(false);

    resolveFirst(staleCatalog);
    await Promise.all([p1, p2]);
    expect(store.getState().pickerCatalogByKey[roomKey]).toEqual(newerCatalog);

    // In-flight load resolving after clearClient is discarded cleanly.
    let resolveAfterClear!: (value: SoundboardPickerCatalog) => void;
    vi.mocked(bridge.getSoundboardPickerCatalog).mockImplementationOnce(
      () => new Promise<SoundboardPickerCatalog>((resolve) => { resolveAfterClear = resolve; }),
    );
    const p4 = store.getState().loadPickerCatalog("acct-1", "!room:example.org");
    store.getState().clearClient("acct-1");
    resolveAfterClear(newerCatalog);
    await p4;
    expect(store.getState().pickerCatalogByKey[roomKey]).toBeUndefined();
    expect(store.getState().loadingPickerCatalogByKey[roomKey]).toBeUndefined();

    // Reset clears all clients' picker catalogs.
    store.setState({
      pickerCatalogByKey: {
        [soundboardRoomStateKey("acct-2", "!other:example.org")]: newerCatalog,
      },
      loadingPickerCatalogByKey: {
        [soundboardRoomStateKey("acct-2", "!other:example.org")]: true,
      },
    });
    store.getState().reset();
    expect(store.getState().pickerCatalogByKey).toEqual({});
    expect(store.getState().loadingPickerCatalogByKey).toEqual({});
  });

  it("invalidates client picker catalogs on pack, sound, and subscription mutations without affecting other clients", async () => {
    const bridge = makeMockBridge();
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());
    const store = createSoundboardStore({ bridge, audioEngine, preferenceStore });

    const acct1Key = soundboardRoomStateKey("acct-1", "!room:example.org");
    const acct2Key = soundboardRoomStateKey("acct-2", "!room:example.org");
    const catalog = makePickerCatalog({ room_id: "!room:example.org" });

    const seedBoth = () => {
      store.setState({
        pickerCatalogByKey: {
          [acct1Key]: catalog,
          [acct2Key]: catalog,
        },
      });
    };

    const mutations: Array<[string, () => Promise<unknown>]> = [
      ["createPersonalPack", () => store.getState().createPersonalPack("acct-1", "Pack")],
      ["updatePersonalPack", () => store.getState().updatePersonalPack("acct-1", "p1", "Renamed")],
      ["deletePersonalPack", () => store.getState().deletePersonalPack("acct-1", "p1")],
      ["addPersonalSound", () => store.getState().addPersonalSound("acct-1", "p1", "s1", "Sound", [1])],
      ["updatePersonalSound", () => store.getState().updatePersonalSound("acct-1", "p1", "s1", "Sound 2")],
      ["deletePersonalSound", () => store.getState().deletePersonalSound("acct-1", "p1", "s1")],
      ["subscribePack", () => store.getState().subscribePack("acct-1", "!other:example.org", "p1")],
      ["unsubscribePack", () => store.getState().unsubscribePack("acct-1", "!other:example.org", "p1")],
      ["recreatePersonalVault", () => store.getState().recreatePersonalVault("acct-1", false)],
      ["createRoomPack", () => store.getState().createRoomPack("acct-1", "!room:example.org", "Room Pack")],
      ["updateRoomPack", () => store.getState().updateRoomPack("acct-1", "!room:example.org", "r1", "Renamed")],
      ["deleteRoomPack", () => store.getState().deleteRoomPack("acct-1", "!room:example.org", "r1")],
      ["addRoomSound", () => store.getState().addRoomSound("acct-1", "!room:example.org", "r1", "s1", "Sound", [1])],
      ["updateRoomSound", () => store.getState().updateRoomSound("acct-1", "!room:example.org", "r1", "s1", "Sound 2")],
      ["deleteRoomSound", () => store.getState().deleteRoomSound("acct-1", "!room:example.org", "r1", "s1")],
    ];

    for (const [label, runMutation] of mutations) {
      seedBoth();
      await runMutation();
      expect(
        store.getState().pickerCatalogByKey[acct1Key],
        `expected ${label} to invalidate acct-1 picker catalog`,
      ).toBeUndefined();
      expect(
        store.getState().pickerCatalogByKey[acct2Key],
        `expected ${label} to preserve acct-2 picker catalog`,
      ).toEqual(catalog);
    }
  });

  it("falls back to pickerCatalogByKey in resolveSoundMetadataFromPacks while blocking foreign encrypted clips", () => {
    const bridge = makeMockBridge();
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore(createMemoryStorage());
    const store = createSoundboardStore({ bridge, audioEngine, preferenceStore });

    const key = soundboardRoomStateKey("acct-1", "!room:example.org");
    store.setState({
      pickerCatalogByKey: {
        [key]: makePickerCatalog({
          room_id: "!room:example.org",
          sections: [
            {
              id: "space:!other-space:example.org",
              kind: "space",
              display_name: "Other Space",
              avatar_url: null,
              source_id: "!other-space:example.org",
              room_kind: "space",
              is_active_context: false,
              is_encrypted: false,
              sounds: [],
              rooms: [
                {
                  room_id: "!other-room:example.org",
                  display_name: "Other Room",
                  avatar_url: null,
                  room_kind: "voice",
                  is_active_room: false,
                  is_encrypted: false,
                  sounds: [
                    {
                      room_id: "!other-room:example.org",
                      pack_key: "default",
                      pack_display_name: "Other Pack",
                      scope: "room",
                      is_external: true,
                      item: makeItem({
                        shortcode: "other_clip",
                        body: "Other Room Clip",
                        url: "mxc://example.org/other-room-clip",
                        emoji: "🎸",
                        emoji_url: "mxc://example.org/guitar",
                        volume: 0.65,
                        duration_ms: 1800,
                      }),
                    },
                    {
                      room_id: "!other-room:example.org",
                      pack_key: "default",
                      pack_display_name: "Other Pack",
                      scope: "room",
                      is_external: true,
                      item: makeItem({
                        shortcode: "foreign_secret",
                        body: "Foreign Secret",
                        url: "mxc://example.org/foreign-secret-catalog",
                        has_encrypted_file: true,
                      }),
                    },
                  ],
                },
              ],
            },
          ],
        }),
      },
    });

    const resolved = store
      .getState()
      .resolveSoundMetadataFromPacks(
        "acct-1",
        "!room:example.org",
        "mxc://example.org/other-room-clip",
      );
    expect(resolved.body).toBe("Other Room Clip");
    expect(resolved.emoji).toBe("🎸");
    expect(resolved.emojiUrl).toBe("mxc://example.org/guitar");
    expect(resolved.volume).toBe(0.65);
    expect(resolved.durationMs).toBe(1800);
    expect(resolved.matchedItem?.shortcode).toBe("other_clip");

    const blockedEncrypted = store
      .getState()
      .resolveSoundMetadataFromPacks(
        "acct-1",
        "!room:example.org",
        "mxc://example.org/foreign-secret-catalog",
        { shortcode: "wire", body: "Wire Fallback" },
      );
    expect(blockedEncrypted.matchedItem).toBeNull();
    expect(blockedEncrypted.body).toBe("Wire Fallback");
  });
});
