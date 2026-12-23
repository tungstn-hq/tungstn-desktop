import { afterEach, describe, expect, it, vi } from "vitest";
import { commandIds } from "@/core/commands/ids";
import type { CommandContext } from "@/core/commands/types";
import type {
  AccountSoundboardState,
  RoomSoundboardPolicy,
  RoomSoundboardState,
  SoundboardItem,
  SoundboardPack,
  SoundboardPickerCatalog,
} from "@/core/types";
import { createSoundboardAudioPreferenceStore } from "../state/soundboard-audio-preferences";
import {
  createSoundboardStore,
  type ActiveVoiceSoundboardContext,
  type SoundboardBridge,
} from "../state/soundboard-store";
import { createSoundboardCommands, resolveFavoriteSlotSound } from "./index";

const CLIENT_ID = "acct-1";
const ROOM_ID = "!voice:example.org";
const VAULT_ROOM_ID = "!vault:example.org";

const EXTERNAL_CTX: CommandContext = {
  source: "external",
  activeRoomId: ROOM_ID,
  target: null,
  phase: "pressed",
};

function makeItem(overrides: Partial<SoundboardItem> = {}): SoundboardItem {
  return {
    shortcode: "airhorn",
    body: "Airhorn",
    url: "mxc://example.org/airhorn",
    emoji: "📣",
    emoji_url: null,
    volume: 1,
    sha256: null,
    duration_ms: 800,
    size: 2048,
    mimetype: "audio/ogg",
    has_encrypted_file: false,
    ...overrides,
  };
}

function makePack(overrides: Partial<SoundboardPack> = {}): SoundboardPack {
  return {
    room_id: VAULT_ROOM_ID,
    pack_key: "personal",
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

function makeActiveVoice(
  overrides: Partial<ActiveVoiceSoundboardContext> = {},
): ActiveVoiceSoundboardContext {
  return {
    sessionId: "sess-1",
    clientId: CLIENT_ID,
    roomId: ROOM_ID,
    isDeafened: false,
    canPublishData: true,
    soundboardPolicy: makePolicy(),
    initialKeyShareCompleted: true,
    hasNonMsc4577Peers: false,
    ...overrides,
  };
}

function makeBridge(
  accountState: AccountSoundboardState,
  roomState: RoomSoundboardState,
  pickerCatalog?: SoundboardPickerCatalog,
): SoundboardBridge {
  return {
    getAccountSoundboardState: vi.fn().mockResolvedValue(accountState),
    getRoomSoundboardState: vi.fn().mockResolvedValue(roomState),
    getSoundboardPickerCatalog: vi.fn().mockResolvedValue(
      pickerCatalog ?? { room_id: roomState.room_id, sections: [] },
    ),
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
    triggerRoomVoiceSoundboard: vi.fn().mockResolvedValue({ play_id: "play-1" }),
    stopRoomVoiceSoundboard: vi.fn().mockResolvedValue({ stopped: true }),
  } as unknown as SoundboardBridge;
}

function makeMockAudioEngine() {
  return {
    playRemoteTrigger: vi.fn().mockResolvedValue({ status: "playing" as const }),
    stopPlayId: vi.fn(),
    stopSender: vi.fn(),
    stopAll: vi.fn(),
    clearCacheByPrefix: vi.fn(),
    renderCompatPcm48kStereoI16: vi.fn().mockResolvedValue(null),
  };
}

describe("soundboardCommands", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolveFavoriteSlotSound respects slot index, allow_external_sounds, and strict-E2EE room isolation", () => {
    const personalItem = makeItem({ shortcode: "horn", body: "Horn" });
    const roomItem = makeItem({
      shortcode: "drum",
      body: "Room Drum",
      url: "mxc://example.org/drum",
    });
    const foreignEncrypted = makeItem({
      shortcode: "secret",
      body: "Other Secret",
      url: "mxc://example.org/secret",
      has_encrypted_file: true,
    });

    const accountState: AccountSoundboardState = {
      vault_status: "ready",
      default_vault_room_id: VAULT_ROOM_ID,
      vault_room_ids: [VAULT_ROOM_ID],
      missing_vault_room_ids: [],
      personal_packs: [makePack({ sounds: [personalItem] })],
      subscribed_packs: [
        makePack({
          room_id: "!other:example.org",
          pack_key: "other",
          scope: "subscribed",
          sounds: [foreignEncrypted],
        }),
      ],
      subscribed_refs: [],
      preferences: {
        favorites: [
          { room_id: VAULT_ROOM_ID, pack_key: "personal", shortcode: "horn" },
          { room_id: ROOM_ID, pack_key: "room", shortcode: "drum" },
          { room_id: "!other:example.org", pack_key: "other", shortcode: "secret" },
        ],
        default_entrance: null,
        room_entrances: {},
        version: 1,
      },
    };
    const roomState: RoomSoundboardState = {
      room_id: ROOM_ID,
      is_encrypted_room: true,
      can_edit: true,
      can_edit_policy: true,
      policy: makePolicy(),
      packs: [
        makePack({
          room_id: ROOM_ID,
          pack_key: "room",
          scope: "room",
          sounds: [roomItem],
        }),
      ],
      parent_space_packs: [],
    };

    // Slot 0 (personal) allowed when external sounds enabled, blocked when disabled.
    expect(
      resolveFavoriteSlotSound({
        accountState,
        roomState,
        roomId: ROOM_ID,
        slotIndex: 0,
        allowExternalSounds: true,
      })?.item.shortcode,
    ).toBe("horn");
    expect(
      resolveFavoriteSlotSound({
        accountState,
        roomState,
        roomId: ROOM_ID,
        slotIndex: 0,
        allowExternalSounds: false,
      }),
    ).toBeNull();

    // Slot 1 (room pack) allowed even when external sounds disabled.
    expect(
      resolveFavoriteSlotSound({
        accountState,
        roomState,
        roomId: ROOM_ID,
        slotIndex: 1,
        allowExternalSounds: false,
      })?.item.shortcode,
    ).toBe("drum");

    // Slot 2 (foreign encrypted clip) ALWAYS blocked outside its owning room.
    expect(
      resolveFavoriteSlotSound({
        accountState,
        roomState,
        roomId: ROOM_ID,
        slotIndex: 2,
        allowExternalSounds: true,
      }),
    ).toBeNull();

    // Out-of-range slot returns null cleanly.
    expect(
      resolveFavoriteSlotSound({
        accountState,
        roomState,
        roomId: ROOM_ID,
        slotIndex: 7,
        allowExternalSounds: true,
      }),
    ).toBeNull();
  });

  it("triggers favorite slot sound when in an eligible call and loads state lazily when absent", async () => {
    const accountState: AccountSoundboardState = {
      vault_status: "ready",
      default_vault_room_id: VAULT_ROOM_ID,
      vault_room_ids: [VAULT_ROOM_ID],
      missing_vault_room_ids: [],
      personal_packs: [makePack()],
      subscribed_packs: [],
      subscribed_refs: [],
      preferences: {
        favorites: [
          { room_id: VAULT_ROOM_ID, pack_key: "personal", shortcode: "airhorn" },
        ],
        default_entrance: null,
        room_entrances: {},
        version: 1,
      },
    };
    const roomState: RoomSoundboardState = {
      room_id: ROOM_ID,
      is_encrypted_room: false,
      can_edit: true,
      can_edit_policy: true,
      policy: makePolicy(),
      packs: [],
      parent_space_packs: [],
    };
    const bridge = makeBridge(accountState, roomState);
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore();
    const stopPreview = vi.fn();
    let activeVoice: ActiveVoiceSoundboardContext | null = makeActiveVoice();
    const soundboardStore = createSoundboardStore({
      bridge,
      audioEngine: audioEngine as never,
      preferenceStore,
      getActiveVoiceContext: () => activeVoice,
    });

    const commands = createSoundboardCommands({
      soundboardStore,
      stopPreview,
      getActiveVoiceContext: () => activeVoice,
    });
    const fav1 = commands.find((cmd) => cmd.id === commandIds.soundboardFavorite1)!;
    const fav2 = commands.find((cmd) => cmd.id === commandIds.soundboardFavorite2)!;

    expect(fav1.canRun?.(EXTERNAL_CTX)).toBe(true);
    await fav1.run(EXTERNAL_CTX);
    expect(bridge.getAccountSoundboardState).toHaveBeenCalledWith(CLIENT_ID);
    expect(bridge.getRoomSoundboardState).toHaveBeenCalledWith(CLIENT_ID, ROOM_ID);
    expect(stopPreview).toHaveBeenCalledTimes(1);
    expect(bridge.triggerRoomVoiceSoundboard).toHaveBeenCalledWith(
      CLIENT_ID,
      ROOM_ID,
      "mxc://example.org/airhorn",
      "airhorn",
      "Airhorn",
      "📣",
      null,
      1,
    );

    // Unassigned slot #2 is a clean no-op.
    await fav2.run(EXTERNAL_CTX);
    expect(bridge.triggerRoomVoiceSoundboard).toHaveBeenCalledTimes(1);

    // Outside call: canRun is false and run is a no-op.
    activeVoice = null;
    expect(fav1.canRun?.(EXTERNAL_CTX)).toBe(false);
    await fav1.run(EXTERNAL_CTX);
    expect(bridge.triggerRoomVoiceSoundboard).toHaveBeenCalledTimes(1);

    // Deafened, canPublishData=false, and policy disabled are clean no-ops.
    for (const blocked of [
      makeActiveVoice({ isDeafened: true }),
      makeActiveVoice({ canPublishData: false }),
      makeActiveVoice({ soundboardPolicy: makePolicy({ enabled: false }) }),
    ]) {
      activeVoice = blocked;
      await fav1.run(EXTERNAL_CTX);
    }
    expect(bridge.triggerRoomVoiceSoundboard).toHaveBeenCalledTimes(1);
  });

  it("soundboard.stopAll stops local preview, all local playback, and own remote clips when in a call", async () => {
    const accountState: AccountSoundboardState = {
      vault_status: "ready",
      default_vault_room_id: VAULT_ROOM_ID,
      vault_room_ids: [VAULT_ROOM_ID],
      missing_vault_room_ids: [],
      personal_packs: [],
      subscribed_packs: [],
      subscribed_refs: [],
      preferences: {
        favorites: [],
        default_entrance: null,
        room_entrances: {},
        version: 1,
      },
    };
    const roomState: RoomSoundboardState = {
      room_id: ROOM_ID,
      is_encrypted_room: false,
      can_edit: true,
      can_edit_policy: true,
      policy: makePolicy(),
      packs: [],
      parent_space_packs: [],
    };
    const bridge = makeBridge(accountState, roomState);
    const audioEngine = makeMockAudioEngine();
    const preferenceStore = createSoundboardAudioPreferenceStore();
    const stopPreview = vi.fn();
    let activeVoice: ActiveVoiceSoundboardContext | null = null;
    const soundboardStore = createSoundboardStore({
      bridge,
      audioEngine: audioEngine as never,
      preferenceStore,
      getActiveVoiceContext: () => activeVoice,
    });

    const commands = createSoundboardCommands({
      soundboardStore,
      stopPreview,
      getActiveVoiceContext: () => activeVoice,
    });
    const stopAll = commands.find((cmd) => cmd.id === commandIds.soundboardStopAll)!;

    // Outside call: still stops preview & local playback without invoking remote stop IPC.
    expect(stopAll.canRun?.(EXTERNAL_CTX)).toBe(true);
    await stopAll.run(EXTERNAL_CTX);
    expect(stopPreview).toHaveBeenCalledTimes(1);
    expect(audioEngine.stopAll).toHaveBeenCalledTimes(1);
    expect(bridge.stopRoomVoiceSoundboard).not.toHaveBeenCalled();

    // In call: also invokes stopAllOwn over IPC.
    activeVoice = makeActiveVoice();
    await stopAll.run(EXTERNAL_CTX);
    expect(stopPreview).toHaveBeenCalledTimes(2);
    expect(audioEngine.stopAll).toHaveBeenCalledTimes(2);
    expect(bridge.stopRoomVoiceSoundboard).toHaveBeenCalledWith(
      CLIENT_ID,
      ROOM_ID,
      null,
      true,
    );
  });

  it("resolveFavoriteSlotSound resolves built-in Tungstn favorites and respects allowExternalSounds", () => {
    const builtinPack = makePack({
      room_id: "!builtin:tungstn.invalid",
      pack_key: "tungstn",
      display_name: "Tungstn",
      can_edit: false,
      scope: "built_in",
      sounds: [
        makeItem({
          shortcode: "rooster",
          body: "Rooster",
          emoji: "🐓",
          url: "mxc://builtin.tungstn.invalid/rooster",
        }),
      ],
    });
    const accountState: AccountSoundboardState = {
      vault_status: "not_created",
      default_vault_room_id: null,
      vault_room_ids: [],
      missing_vault_room_ids: [],
      personal_packs: [],
      subscribed_packs: [],
      subscribed_refs: [],
      builtin_packs: [builtinPack],
      preferences: {
        version: 1,
        favorites: [
          {
            room_id: "!builtin:tungstn.invalid",
            pack_key: "tungstn",
            shortcode: "rooster",
          },
        ],
        room_entrances: {},
      },
    };
    const roomState: RoomSoundboardState = {
      room_id: ROOM_ID,
      is_encrypted_room: false,
      can_edit: false,
      can_edit_policy: false,
      policy: makePolicy(),
      packs: [],
      parent_space_packs: [],
    };

    const allowed = resolveFavoriteSlotSound({
      accountState,
      roomState,
      roomId: ROOM_ID,
      slotIndex: 0,
      allowExternalSounds: true,
    });
    expect(allowed?.displayName).toBe("Rooster");
    expect(allowed?.item.url).toBe("mxc://builtin.tungstn.invalid/rooster");

    const blocked = resolveFavoriteSlotSound({
      accountState,
      roomState,
      roomId: ROOM_ID,
      slotIndex: 0,
      allowExternalSounds: false,
    });
    expect(blocked).toBeNull();
  });

  it("lazy-loads pickerCatalog to trigger favorited sounds from non-subscribed joined rooms while enforcing policy and E2EE", async () => {
    const joinedRoomId = "!other-joined:example.org";
    const joinedItem = makeItem({
      shortcode: "oof",
      body: "Oof",
      emoji: "🤯",
      url: "mxc://example.org/oof",
    });
    const foreignEncryptedItem = makeItem({
      shortcode: "secret",
      body: "Secret",
      url: "mxc://example.org/secret",
      has_encrypted_file: true,
    });

    const accountState: AccountSoundboardState = {
      vault_status: "not_created",
      default_vault_room_id: null,
      vault_room_ids: [],
      missing_vault_room_ids: [],
      personal_packs: [],
      subscribed_packs: [],
      subscribed_refs: [],
      builtin_packs: [],
      preferences: {
        version: 1,
        favorites: [
          { room_id: joinedRoomId, pack_key: "default", shortcode: "oof" },
          { room_id: joinedRoomId, pack_key: "default", shortcode: "secret" },
        ],
        room_entrances: {},
      },
    };
    const roomState: RoomSoundboardState = {
      room_id: ROOM_ID,
      is_encrypted_room: false,
      can_edit: false,
      can_edit_policy: false,
      policy: makePolicy({ allow_external_sounds: true }),
      packs: [],
      parent_space_packs: [],
    };
    const pickerCatalog: SoundboardPickerCatalog = {
      room_id: ROOM_ID,
      sections: [
        {
          id: `room:${joinedRoomId}`,
          kind: "room",
          source_id: joinedRoomId,
          display_name: "Other Room",
          avatar_url: null,
          room_kind: "voice",
          is_encrypted: false,
          is_active_context: false,
          sounds: [
            {
              room_id: joinedRoomId,
              pack_key: "default",
              pack_display_name: "Other Pack",
              scope: "room",
              item: joinedItem,
              is_external: true,
            },
            {
              room_id: joinedRoomId,
              pack_key: "default",
              pack_display_name: "Other Pack",
              scope: "room",
              item: foreignEncryptedItem,
              is_external: true,
            },
          ],
          rooms: [],
        },
      ],
    };

    const bridge = makeBridge(accountState, roomState, pickerCatalog);
    const audioEngine = {
      playRemoteTrigger: vi.fn().mockResolvedValue({ status: "played" }),
      stopPlay: vi.fn(),
      stopSender: vi.fn(),
      stopAll: vi.fn(),
      clearCache: vi.fn(),
      clearCacheByPrefix: vi.fn(),
    };
    const store = createSoundboardStore({
      bridge,
      audioEngine,
      preferenceStore: createSoundboardAudioPreferenceStore(),
      getActiveVoiceContext: () => makeActiveVoice(),
    });
    const commands = createSoundboardCommands({
      soundboardStore: store,
      stopPreview: vi.fn(),
      getActiveVoiceContext: () => makeActiveVoice(),
    });

    const fav1 = commands.find((cmd) => cmd.id === commandIds.soundboardFavorite1);
    await fav1?.run(EXTERNAL_CTX);

    expect(bridge.getSoundboardPickerCatalog).toHaveBeenCalledWith(CLIENT_ID, ROOM_ID);
    expect(bridge.triggerRoomVoiceSoundboard).toHaveBeenCalledWith(
      CLIENT_ID,
      ROOM_ID,
      "mxc://example.org/oof",
      "oof",
      "Oof",
      "🤯",
      null,
      1,
    );

    // Foreign encrypted favorite in slot #2 must never resolve/trigger.
    expect(
      resolveFavoriteSlotSound({
        accountState,
        roomState,
        pickerCatalog,
        roomId: ROOM_ID,
        slotIndex: 1,
        allowExternalSounds: true,
      }),
    ).toBeNull();

    // External sound in slot #1 is blocked when allow_external_sounds is false.
    expect(
      resolveFavoriteSlotSound({
        accountState,
        roomState,
        pickerCatalog,
        roomId: ROOM_ID,
        slotIndex: 0,
        allowExternalSounds: false,
      }),
    ).toBeNull();
  });
});
