import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import type {
  AccountSoundboardState,
  RoomSoundboardPolicy,
  RoomSoundboardState,
  SoundboardItem,
  SoundboardPack,
  VoipMediaSessionLifecycle,
  VoipMediaSessionSnapshot,
} from "@/core/types";
import type { VoiceSession, VoiceState } from "@/features/voice";
import { createSoundboardAudioPreferenceStore } from "./soundboard-audio-preferences";
import {
  createSoundboardStore,
  type SoundboardBridge,
} from "./soundboard-store";
import {
  ENTRANCE_SOUND_E2EE_DELAY_MS,
  ENTRANCE_SOUND_MAX_PARTICIPANTS,
  ENTRANCE_SOUND_UNENCRYPTED_DELAY_MS,
  evaluateEntranceSoundReadiness,
  resolveEntranceSoundForRoom,
  startSoundboardVoiceLifecycle,
} from "./soundboard-voice-lifecycle";

const CLIENT_ID = "acct-1";
const ROOM_ID = "!voice:example.org";
const VAULT_ROOM_ID = "!vault:example.org";

function makeItem(overrides: Partial<SoundboardItem> = {}): SoundboardItem {
  return {
    shortcode: "chime",
    body: "Chime",
    url: "mxc://example.org/chime",
    emoji: "🔔",
    emoji_url: null,
    volume: 1,
    sha256: null,
    duration_ms: 900,
    size: 4096,
    mimetype: "audio/ogg",
    has_encrypted_file: false,
    ...overrides,
  };
}

function makePack(overrides: Partial<SoundboardPack> = {}): SoundboardPack {
  return {
    room_id: VAULT_ROOM_ID,
    pack_key: "default",
    display_name: "Personal",
    attribution: null,
    avatar_url: null,
    can_edit: true,
    raw_content_bytes: 256,
    scope: "personal",
    sounds: [makeItem()],
    ...overrides,
  };
}

function makePolicy(
  overrides: Partial<RoomSoundboardPolicy> = {},
): RoomSoundboardPolicy {
  return {
    enabled: true,
    allow_external_sounds: true,
    play_power_level: 0,
    version: 1,
    ...overrides,
  };
}

function makeParticipant(
  index: number,
): VoipMediaSessionSnapshot["participants"][number] {
  return {
    id: `PA_${index}`,
    identity: `@user${index}:example.org:DEV${index}`,
    name: `User ${index}`,
    local: index === 0,
    encrypted: true,
    state: "active",
    connection_quality: "excellent",
    speaking: false,
    publications: [],
  };
}

function makeNativeMedia(
  overrides: Partial<VoipMediaSessionSnapshot> = {},
): VoipMediaSessionSnapshot {
  return {
    session_id: "sess-1",
    generation: 1,
    revision: 1,
    lifecycle: "joined",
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
    participants: [makeParticipant(0), makeParticipant(1)],
    screen_share: null,
    can_publish_data: true,
    soundboard_policy: makePolicy(),
    initial_key_share_completed: true,
    has_non_msc4577_peers: false,
    ...overrides,
  };
}

function makeVoiceSession(overrides: Partial<VoiceSession> = {}): VoiceSession {
  return {
    sessionId: "sess-1",
    clientId: CLIENT_ID,
    roomId: ROOM_ID,
    liveKitServerUrl: "wss://livekit.example.org",
    isMuted: false,
    isDeafened: false,
    isPushToTalkEnabled: false,
    isPushToTalkActive: false,
    isTransmitting: true,
    e2eeRequired: true,
    e2eeEnabled: true,
    e2eeSetup: true,
    e2eeKeyId: "k1",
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
    audioPublications: [],
    audioTracks: [],
    nativeMedia: makeNativeMedia(),
    ...overrides,
  };
}

function makeAccountState(
  overrides: Partial<AccountSoundboardState> = {},
): AccountSoundboardState {
  return {
    vault_status: "ready",
    default_vault_room_id: VAULT_ROOM_ID,
    vault_room_ids: [VAULT_ROOM_ID],
    missing_vault_room_ids: [],
    personal_packs: [makePack()],
    subscribed_packs: [],
    subscribed_refs: [],
    preferences: {
      favorites: [],
      default_entrance: {
        room_id: VAULT_ROOM_ID,
        pack_key: "default",
        shortcode: "chime",
      },
      room_entrances: {},
      version: 1,
    },
    ...overrides,
  };
}

function makeRoomState(
  overrides: Partial<RoomSoundboardState> = {},
): RoomSoundboardState {
  return {
    room_id: ROOM_ID,
    is_encrypted_room: true,
    can_edit: true,
    can_edit_policy: true,
    policy: makePolicy(),
    packs: [],
    parent_space_packs: [],
    ...overrides,
  };
}

function makeBridge(
  accountState: AccountSoundboardState,
  roomState: RoomSoundboardState,
): SoundboardBridge {
  return {
    getAccountSoundboardState: vi.fn().mockResolvedValue(accountState),
    getRoomSoundboardState: vi.fn().mockResolvedValue(roomState),
    createPersonalSoundboardPack: vi.fn(),
    updatePersonalSoundboardPack: vi.fn(),
    deletePersonalSoundboardPack: vi.fn(),
    addPersonalSoundboardSound: vi.fn(),
    updatePersonalSoundboardSound: vi.fn(),
    deletePersonalSoundboardSound: vi.fn(),
    createRoomSoundboardPack: vi.fn(),
    updateRoomSoundboardPack: vi.fn(),
    deleteRoomSoundboardPack: vi.fn(),
    addRoomSoundboardSound: vi.fn(),
    updateRoomSoundboardSound: vi.fn(),
    deleteRoomSoundboardSound: vi.fn(),
    setRoomSoundboardPolicy: vi.fn(),
    subscribeSoundboardPack: vi.fn(),
    unsubscribeSoundboardPack: vi.fn(),
    setSoundboardPreferences: vi.fn(),
    recreatePersonalSoundboardVault: vi.fn(),
    sharePersonalSoundboardPack: vi.fn(),
    prefetchSoundboardPack: vi.fn().mockResolvedValue(undefined),
    triggerRoomVoiceSoundboard: vi.fn().mockResolvedValue({ play_id: "play-entrance" }),
    stopRoomVoiceSoundboard: vi.fn().mockResolvedValue({ stopped: true }),
  } as unknown as SoundboardBridge;
}

function createFakeVoiceStore(
  initial: VoiceState["joinState"] = { status: "uninitialized" },
) {
  return createStore<Pick<VoiceState, "joinState">>()(() => ({
    joinState: initial,
  }));
}

function createMockAudioEngine() {
  return {
    setMasterVolume: vi.fn(),
    setMuted: vi.fn(),
    stopSender: vi.fn(),
    stopAll: vi.fn(),
    playRemoteTrigger: vi.fn().mockResolvedValue({ status: "playing" as const }),
    stopPlayId: vi.fn(),
    clearCacheByPrefix: vi.fn(),
    renderCompatPcm48kStereoI16: vi.fn().mockResolvedValue(null),
  };
}

describe("soundboard-voice-lifecycle entrance sounds", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("evaluateEntranceSoundReadiness", () => {
    it("waits until joined and (for E2EE) initial key share is completed, then returns expected delay", () => {
      expect(
        evaluateEntranceSoundReadiness({
          lifecycle: "connecting",
          e2eeRequired: true,
          initialKeyShareCompleted: false,
          isDeafened: false,
          canPublishData: true,
          policyEnabled: true,
          participantCount: 2,
        }),
      ).toEqual({ status: "wait" });

      expect(
        evaluateEntranceSoundReadiness({
          lifecycle: "joined",
          e2eeRequired: true,
          initialKeyShareCompleted: false,
          isDeafened: false,
          canPublishData: true,
          policyEnabled: true,
          participantCount: 2,
        }),
      ).toEqual({ status: "wait" });

      expect(
        evaluateEntranceSoundReadiness({
          lifecycle: "joined",
          e2eeRequired: true,
          initialKeyShareCompleted: true,
          isDeafened: false,
          canPublishData: true,
          policyEnabled: true,
          participantCount: ENTRANCE_SOUND_MAX_PARTICIPANTS,
        }),
      ).toEqual({ status: "ready", delayMs: ENTRANCE_SOUND_E2EE_DELAY_MS });

      expect(
        evaluateEntranceSoundReadiness({
          lifecycle: "joined",
          e2eeRequired: false,
          initialKeyShareCompleted: false,
          isDeafened: false,
          canPublishData: true,
          policyEnabled: true,
          participantCount: 1,
        }),
      ).toEqual({
        status: "ready",
        delayMs: ENTRANCE_SOUND_UNENCRYPTED_DELAY_MS,
      });
    });

    it("marks reconnecting, terminal lifecycles, deafened, denied publish, disabled policy, and >12 participants ineligible", () => {
      const blockedLifecycles: VoipMediaSessionLifecycle[] = [
        "reconnecting",
        "closing",
        "closed",
        "failed",
      ];
      for (const lifecycle of blockedLifecycles) {
        expect(
          evaluateEntranceSoundReadiness({
            lifecycle,
            e2eeRequired: false,
            initialKeyShareCompleted: true,
            isDeafened: false,
            canPublishData: true,
            policyEnabled: true,
            participantCount: 2,
          }),
        ).toEqual({ status: "ineligible" });
      }

      expect(
        evaluateEntranceSoundReadiness({
          lifecycle: "joined",
          e2eeRequired: false,
          initialKeyShareCompleted: true,
          isDeafened: true,
          canPublishData: true,
          policyEnabled: true,
          participantCount: 2,
        }),
      ).toEqual({ status: "ineligible" });

      expect(
        evaluateEntranceSoundReadiness({
          lifecycle: "joined",
          e2eeRequired: false,
          initialKeyShareCompleted: true,
          isDeafened: false,
          canPublishData: false,
          policyEnabled: true,
          participantCount: 2,
        }),
      ).toEqual({ status: "ineligible" });

      expect(
        evaluateEntranceSoundReadiness({
          lifecycle: "joined",
          e2eeRequired: false,
          initialKeyShareCompleted: true,
          isDeafened: false,
          canPublishData: true,
          policyEnabled: false,
          participantCount: 2,
        }),
      ).toEqual({ status: "ineligible" });

      expect(
        evaluateEntranceSoundReadiness({
          lifecycle: "joined",
          e2eeRequired: false,
          initialKeyShareCompleted: true,
          isDeafened: false,
          canPublishData: true,
          policyEnabled: true,
          participantCount: ENTRANCE_SOUND_MAX_PARTICIPANTS + 1,
        }),
      ).toEqual({ status: "ineligible" });
    });
  });

  describe("resolveEntranceSoundForRoom", () => {
    it("prefers room_entrances[roomId] over default_entrance, enforces allow_external_sounds, and blocks cross-room encrypted clips", () => {
      const roomSound = makeItem({
        shortcode: "fanfare",
        body: "Room Fanfare",
        url: "mxc://example.org/fanfare",
      });
      const ownEncrypted = makeItem({
        shortcode: "own_sec",
        body: "Own Secret",
        url: "mxc://example.org/own-sec",
        has_encrypted_file: true,
      });
      const otherEncrypted = makeItem({
        shortcode: "other_sec",
        body: "Other Secret",
        url: "mxc://example.org/other-sec",
        has_encrypted_file: true,
      });
      const roomState = makeRoomState({
        packs: [
          makePack({
            room_id: ROOM_ID,
            pack_key: "room_pack",
            scope: "room",
            sounds: [roomSound, ownEncrypted],
          }),
        ],
      });
      const accountState = makeAccountState({
        subscribed_packs: [
          makePack({
            room_id: "!other-room:example.org",
            pack_key: "other_pack",
            scope: "subscribed",
            sounds: [otherEncrypted],
          }),
        ],
        preferences: {
          favorites: [],
          default_entrance: {
            room_id: VAULT_ROOM_ID,
            pack_key: "default",
            shortcode: "chime",
          },
          room_entrances: {
            [ROOM_ID]: {
              room_id: ROOM_ID,
              pack_key: "room_pack",
              shortcode: "fanfare",
            },
          },
          version: 1,
        },
      });

      // Room override wins over account default.
      const resolvedOverride = resolveEntranceSoundForRoom(
        accountState,
        roomState,
        ROOM_ID,
        makePolicy({ allow_external_sounds: false }),
      );
      expect(resolvedOverride?.item.shortcode).toBe("fanfare");

      // Without room override, personal default is blocked when allow_external_sounds is false.
      const noOverrideAccount: AccountSoundboardState = {
        ...accountState,
        preferences: { ...accountState.preferences, room_entrances: {} },
      };
      expect(
        resolveEntranceSoundForRoom(
          noOverrideAccount,
          roomState,
          ROOM_ID,
          makePolicy({ allow_external_sounds: false }),
        ),
      ).toBeNull();
      expect(
        resolveEntranceSoundForRoom(
          noOverrideAccount,
          roomState,
          ROOM_ID,
          makePolicy({ allow_external_sounds: true }),
        )?.item.shortcode,
      ).toBe("chime");

      // Own-room encrypted clip IS allowed in its owning room.
      const ownEncryptedAccount: AccountSoundboardState = {
        ...accountState,
        preferences: {
          ...accountState.preferences,
          room_entrances: {
            [ROOM_ID]: {
              room_id: ROOM_ID,
              pack_key: "room_pack",
              shortcode: "own_sec",
            },
          },
        },
      };
      expect(
        resolveEntranceSoundForRoom(
          ownEncryptedAccount,
          roomState,
          ROOM_ID,
          makePolicy(),
        )?.item.shortcode,
      ).toBe("own_sec");

      // Cross-room encrypted clip is strictly blocked even when allow_external_sounds is true.
      const crossEncryptedAccount: AccountSoundboardState = {
        ...accountState,
        preferences: {
          ...accountState.preferences,
          room_entrances: {
            [ROOM_ID]: {
              room_id: "!other-room:example.org",
              pack_key: "other_pack",
              shortcode: "other_sec",
            },
          },
        },
      };
      expect(
        resolveEntranceSoundForRoom(
          crossEncryptedAccount,
          roomState,
          ROOM_ID,
          makePolicy({ allow_external_sounds: true }),
        ),
      ).toBeNull();
    });
  });

  describe("startSoundboardVoiceLifecycle scheduling", () => {
    it("waits for initial_key_share_completed in E2EE rooms plus 1000ms key-use delay, then fires exactly once", async () => {
      const accountState = makeAccountState();
      const roomState = makeRoomState();
      const bridge = makeBridge(accountState, roomState);
      const audioEngine = createMockAudioEngine();
      const preferenceStore = createSoundboardAudioPreferenceStore();
      const voiceStore = createFakeVoiceStore();
      const soundboardStore = createSoundboardStore({
        bridge,
        audioEngine: audioEngine as never,
        preferenceStore,
        getActiveVoiceContext: () => null,
      });

      const stop = startSoundboardVoiceLifecycle({
        voiceStore: voiceStore as never,
        soundboardStore,
        preferenceStore,
        audioEngine,
        updateNativeAudioOutputs: vi.fn(),
      });

      // Join E2EE room BEFORE initial key share completes.
      voiceStore.setState({
        joinState: {
          status: "success",
          data: makeVoiceSession({
            e2eeRequired: true,
            nativeMedia: makeNativeMedia({ initial_key_share_completed: false }),
          }),
        },
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(bridge.triggerRoomVoiceSoundboard).not.toHaveBeenCalled();

      // Key share completes -> timer starts for 1000ms.
      voiceStore.setState({
        joinState: {
          status: "success",
          data: makeVoiceSession({
            e2eeRequired: true,
            nativeMedia: makeNativeMedia({
              revision: 2,
              initial_key_share_completed: true,
            }),
          }),
        },
      });
      await vi.advanceTimersByTimeAsync(999);
      expect(bridge.triggerRoomVoiceSoundboard).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(bridge.triggerRoomVoiceSoundboard).toHaveBeenCalledTimes(1);
      expect(bridge.triggerRoomVoiceSoundboard).toHaveBeenCalledWith(
        CLIENT_ID,
        ROOM_ID,
        "mxc://example.org/chime",
        "chime",
        "Chime",
        "🔔",
        null,
        1,
      );

      // Subsequent snapshot updates for the same sessionId must NOT re-trigger.
      voiceStore.setState({
        joinState: {
          status: "success",
          data: makeVoiceSession({
            e2eeRequired: true,
            nativeMedia: makeNativeMedia({
              revision: 3,
              initial_key_share_completed: true,
            }),
          }),
        },
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(bridge.triggerRoomVoiceSoundboard).toHaveBeenCalledTimes(1);

      stop();
    });

    it("uses 300ms delay for unencrypted calls and never fires on Reconnecting -> Joined", async () => {
      const accountState = makeAccountState();
      const roomState = makeRoomState({ is_encrypted_room: false });
      const bridge = makeBridge(accountState, roomState);
      const audioEngine = createMockAudioEngine();
      const preferenceStore = createSoundboardAudioPreferenceStore();
      const voiceStore = createFakeVoiceStore();
      const soundboardStore = createSoundboardStore({
        bridge,
        audioEngine: audioEngine as never,
        preferenceStore,
        getActiveVoiceContext: () => null,
      });

      const stop = startSoundboardVoiceLifecycle({
        voiceStore: voiceStore as never,
        soundboardStore,
        preferenceStore,
        audioEngine,
        updateNativeAudioOutputs: vi.fn(),
      });

      // Session 1: first observed lifecycle is reconnecting -> NEVER fires when it joins.
      voiceStore.setState({
        joinState: {
          status: "success",
          data: makeVoiceSession({
            sessionId: "sess-reconnect",
            e2eeRequired: false,
            nativeMedia: makeNativeMedia({
              session_id: "sess-reconnect",
              lifecycle: "reconnecting",
              initial_key_share_completed: true,
            }),
          }),
        },
      });
      voiceStore.setState({
        joinState: {
          status: "success",
          data: makeVoiceSession({
            sessionId: "sess-reconnect",
            e2eeRequired: false,
            nativeMedia: makeNativeMedia({
              session_id: "sess-reconnect",
              revision: 2,
              lifecycle: "joined",
              initial_key_share_completed: true,
            }),
          }),
        },
      });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(bridge.triggerRoomVoiceSoundboard).not.toHaveBeenCalled();

      // Session 2: fresh unencrypted join fires after 300ms.
      voiceStore.setState({
        joinState: {
          status: "success",
          data: makeVoiceSession({
            sessionId: "sess-unenc",
            e2eeRequired: false,
            nativeMedia: makeNativeMedia({
              session_id: "sess-unenc",
              lifecycle: "joined",
              initial_key_share_completed: true,
            }),
          }),
        },
      });
      await vi.advanceTimersByTimeAsync(299);
      expect(bridge.triggerRoomVoiceSoundboard).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(bridge.triggerRoomVoiceSoundboard).toHaveBeenCalledTimes(1);

      stop();
    });

    it("cancels scheduled entrance sound immediately on leave, deafen, reconnect, or participant spike > 12", async () => {
      const accountState = makeAccountState();
      const roomState = makeRoomState();
      const bridge = makeBridge(accountState, roomState);
      const audioEngine = createMockAudioEngine();
      const preferenceStore = createSoundboardAudioPreferenceStore();
      const voiceStore = createFakeVoiceStore();
      const soundboardStore = createSoundboardStore({
        bridge,
        audioEngine: audioEngine as never,
        preferenceStore,
        getActiveVoiceContext: () => null,
      });

      const stop = startSoundboardVoiceLifecycle({
        voiceStore: voiceStore as never,
        soundboardStore,
        preferenceStore,
        audioEngine,
        updateNativeAudioOutputs: vi.fn(),
      });

      // Case 1: deafen mid-timer cancels permanently for that session.
      voiceStore.setState({
        joinState: {
          status: "success",
          data: makeVoiceSession({ sessionId: "sess-deafen" }),
        },
      });
      await vi.advanceTimersByTimeAsync(400);
      voiceStore.setState({
        joinState: {
          status: "success",
          data: makeVoiceSession({ sessionId: "sess-deafen", isDeafened: true }),
        },
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(bridge.triggerRoomVoiceSoundboard).not.toHaveBeenCalled();

      // Case 2: leave call mid-timer cancels.
      voiceStore.setState({
        joinState: {
          status: "success",
          data: makeVoiceSession({ sessionId: "sess-leave" }),
        },
      });
      await vi.advanceTimersByTimeAsync(500);
      voiceStore.setState({ joinState: { status: "uninitialized" } });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(bridge.triggerRoomVoiceSoundboard).not.toHaveBeenCalled();

      // Case 3: call grows past 12 participants mid-timer cancels.
      voiceStore.setState({
        joinState: {
          status: "success",
          data: makeVoiceSession({ sessionId: "sess-crowd" }),
        },
      });
      await vi.advanceTimersByTimeAsync(500);
      voiceStore.setState({
        joinState: {
          status: "success",
          data: makeVoiceSession({
            sessionId: "sess-crowd",
            nativeMedia: makeNativeMedia({
              participants: Array.from({ length: 13 }, (_, i) => makeParticipant(i)),
            }),
          }),
        },
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(bridge.triggerRoomVoiceSoundboard).not.toHaveBeenCalled();

      stop();
    });

    it("logs a quiet warning without throwing if entrance trigger fails (e.g. insufficient power level)", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const accountState = makeAccountState();
      const roomState = makeRoomState();
      const bridge = makeBridge(accountState, roomState);
      vi.mocked(bridge.triggerRoomVoiceSoundboard).mockRejectedValue(
        new Error("SOUNDBOARD_POLICY_DISABLED: insufficient power level"),
      );
      const audioEngine = createMockAudioEngine();
      const preferenceStore = createSoundboardAudioPreferenceStore();
      const voiceStore = createFakeVoiceStore();
      const soundboardStore = createSoundboardStore({
        bridge,
        audioEngine: audioEngine as never,
        preferenceStore,
        getActiveVoiceContext: () => null,
      });

      const stop = startSoundboardVoiceLifecycle({
        voiceStore: voiceStore as never,
        soundboardStore,
        preferenceStore,
        audioEngine,
        updateNativeAudioOutputs: vi.fn(),
      });

      voiceStore.setState({
        joinState: {
          status: "success",
          data: makeVoiceSession({ e2eeRequired: false }),
        },
      });
      await vi.advanceTimersByTimeAsync(ENTRANCE_SOUND_UNENCRYPTED_DELAY_MS + 10);

      expect(bridge.triggerRoomVoiceSoundboard).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        "[soundboard-voice-lifecycle] Entrance sound trigger failed",
        expect.objectContaining({ roomId: ROOM_ID }),
      );

      stop();
    });

    it("permanently cancels in-flight entrance execution if reconnecting, deafened, or >12 participants occurs during await stateLoadPromise", async () => {
      const accountState = makeAccountState();
      const roomState = makeRoomState();

      const scenarios = [
        {
          sessionId: "sess-inflight-reconnect",
          interrupt: (voiceStore: ReturnType<typeof createFakeVoiceStore>) => {
            voiceStore.setState({
              joinState: {
                status: "success",
                data: makeVoiceSession({
                  sessionId: "sess-inflight-reconnect",
                  e2eeRequired: false,
                  nativeMedia: makeNativeMedia({
                    session_id: "sess-inflight-reconnect",
                    revision: 2,
                    lifecycle: "reconnecting",
                  }),
                }),
              },
            });
            voiceStore.setState({
              joinState: {
                status: "success",
                data: makeVoiceSession({
                  sessionId: "sess-inflight-reconnect",
                  e2eeRequired: false,
                  nativeMedia: makeNativeMedia({
                    session_id: "sess-inflight-reconnect",
                    revision: 3,
                    lifecycle: "joined",
                  }),
                }),
              },
            });
          },
        },
        {
          sessionId: "sess-inflight-deafen",
          interrupt: (voiceStore: ReturnType<typeof createFakeVoiceStore>) => {
            voiceStore.setState({
              joinState: {
                status: "success",
                data: makeVoiceSession({
                  sessionId: "sess-inflight-deafen",
                  e2eeRequired: false,
                  isDeafened: true,
                  nativeMedia: makeNativeMedia({
                    session_id: "sess-inflight-deafen",
                    revision: 2,
                    lifecycle: "joined",
                  }),
                }),
              },
            });
            voiceStore.setState({
              joinState: {
                status: "success",
                data: makeVoiceSession({
                  sessionId: "sess-inflight-deafen",
                  e2eeRequired: false,
                  isDeafened: false,
                  nativeMedia: makeNativeMedia({
                    session_id: "sess-inflight-deafen",
                    revision: 3,
                    lifecycle: "joined",
                  }),
                }),
              },
            });
          },
        },
        {
          sessionId: "sess-inflight-crowd",
          interrupt: (voiceStore: ReturnType<typeof createFakeVoiceStore>) => {
            voiceStore.setState({
              joinState: {
                status: "success",
                data: makeVoiceSession({
                  sessionId: "sess-inflight-crowd",
                  e2eeRequired: false,
                  nativeMedia: makeNativeMedia({
                    session_id: "sess-inflight-crowd",
                    revision: 2,
                    lifecycle: "joined",
                    participants: Array.from({ length: 13 }, (_, i) =>
                      makeParticipant(i),
                    ),
                  }),
                }),
              },
            });
            voiceStore.setState({
              joinState: {
                status: "success",
                data: makeVoiceSession({
                  sessionId: "sess-inflight-crowd",
                  e2eeRequired: false,
                  nativeMedia: makeNativeMedia({
                    session_id: "sess-inflight-crowd",
                    revision: 3,
                    lifecycle: "joined",
                    participants: [makeParticipant(0), makeParticipant(1)],
                  }),
                }),
              },
            });
          },
        },
      ];

      for (const scenario of scenarios) {
        let resolveAccount!: (value: AccountSoundboardState) => void;
        const bridge = makeBridge(accountState, roomState);
        vi.mocked(bridge.getAccountSoundboardState).mockImplementation(
          () =>
            new Promise<AccountSoundboardState>((resolve) => {
              resolveAccount = resolve;
            }),
        );
        const audioEngine = createMockAudioEngine();
        const preferenceStore = createSoundboardAudioPreferenceStore();
        const voiceStore = createFakeVoiceStore();
        const soundboardStore = createSoundboardStore({
          bridge,
          audioEngine: audioEngine as never,
          preferenceStore,
          getActiveVoiceContext: () => null,
        });

        const stop = startSoundboardVoiceLifecycle({
          voiceStore: voiceStore as never,
          soundboardStore,
          preferenceStore,
          audioEngine,
          updateNativeAudioOutputs: vi.fn(),
        });

        voiceStore.setState({
          joinState: {
            status: "success",
            data: makeVoiceSession({
              sessionId: scenario.sessionId,
              e2eeRequired: false,
              nativeMedia: makeNativeMedia({
                session_id: scenario.sessionId,
                lifecycle: "joined",
              }),
            }),
          },
        });

        // Advance past the join delay so executeEntranceSound is suspended on `await stateLoadPromise`.
        await vi.advanceTimersByTimeAsync(ENTRANCE_SOUND_UNENCRYPTED_DELAY_MS + 10);
        expect(bridge.triggerRoomVoiceSoundboard).not.toHaveBeenCalled();

        // Interrupt and immediately recover BEFORE stateLoadPromise settles.
        scenario.interrupt(voiceStore);

        // Now resolve stateLoadPromise and flush timers/microtasks.
        resolveAccount(accountState);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(bridge.triggerRoomVoiceSoundboard).not.toHaveBeenCalled();

        stop();
      }
    });

    it("resolves built-in Tungstn entrance sounds and respects allow_external_sounds", () => {
      const accountState: AccountSoundboardState = {
        vault_status: "not_created",
        default_vault_room_id: null,
        vault_room_ids: [],
        missing_vault_room_ids: [],
        personal_packs: [],
        subscribed_packs: [],
        subscribed_refs: [],
        builtin_packs: [
          {
            room_id: "!builtin:tungstn.invalid",
            pack_key: "tungstn",
            display_name: "Tungstn",
            attribution: "Built-in Tungstn soundboard",
            avatar_url: null,
            can_edit: false,
            raw_content_bytes: 0,
            scope: "built_in",
            sounds: [
              {
                shortcode: "heavenly_choir",
                body: "Heavenly Choir",
                url: "mxc://builtin.tungstn.invalid/heavenly_choir",
                emoji: "😇",
                emoji_url: null,
                volume: 1,
                sha256: null,
                duration_ms: 3106,
                size: 41839,
                mimetype: "audio/ogg",
                has_encrypted_file: false,
              },
            ],
          },
        ],
        preferences: {
          version: 1,
          favorites: [],
          default_entrance: {
            room_id: "!builtin:tungstn.invalid",
            pack_key: "tungstn",
            shortcode: "heavenly_choir",
          },
          room_entrances: {},
        },
      };

      const resolved = resolveEntranceSoundForRoom(
        accountState,
        undefined,
        "!voice:example.org",
        { enabled: true, allow_external_sounds: true },
      );
      expect(resolved?.displayName).toBe("Heavenly Choir");
      expect(resolved?.item.url).toBe(
        "mxc://builtin.tungstn.invalid/heavenly_choir",
      );

      const blocked = resolveEntranceSoundForRoom(
        accountState,
        undefined,
        "!voice:example.org",
        { enabled: true, allow_external_sounds: false },
      );
      expect(blocked).toBeNull();
    });
  });
});
