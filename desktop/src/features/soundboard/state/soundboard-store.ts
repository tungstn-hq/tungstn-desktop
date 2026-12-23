import { create, type StoreApi, type UseBoundStore } from "zustand";
import * as defaultSoundboardBridge from "@/core/bridge/soundboard";
import type {
  AccountSoundboardState,
  AppEvent,
  RoomSoundboardPolicy,
  RoomSoundboardState,
  SharedSoundboardPackResult,
  SoundboardItem,
  SoundboardPack,
  SoundboardPickerCatalog,
  SoundboardPickerSound,
  SoundboardPreferences,
  SoundboardPrefetchItem,
  SoundboardPrefetchResult,
  SoundboardStopResult,
  SoundboardTriggerResult,
  SubscribedSoundboardPackRef,
} from "@/core/types";
import {
  SOUNDBOARD_STALE_TRIGGER_MS,
  encodeBytesToBase64,
  soundboardAudioEngine as defaultSoundboardAudioEngine,
  soundboardDecodedCacheKey,
  type SoundboardAudioEngine,
} from "../audio/soundboard-audio-engine";
import {
  useSoundboardAudioPreferenceStore as defaultPreferenceStore,
  type SoundboardAudioPreferenceStore,
} from "./soundboard-audio-preferences";

export const SOUNDBOARD_TOAST_MAX_DURATION_MS = 15_000;
export const SOUNDBOARD_TOAST_DEFAULT_DURATION_MS = 4_500;
export const SOUNDBOARD_TOAST_MIN_DURATION_MS = 1_200;
export const BUILTIN_SOUNDBOARD_MXC_PREFIX = "mxc://builtin.tungstn.invalid/";

export type VoipSoundboardPlayedPayload = Extract<
  AppEvent,
  { domain: "VoipSoundboardPlayed" }
>["payload"];

export type VoipSoundboardStoppedPayload = Extract<
  AppEvent,
  { domain: "VoipSoundboardStopped" }
>["payload"];

export interface ActiveSoundboardToast {
  playId: string;
  clientId: string;
  sessionId: string;
  roomId: string;
  senderUserId: string;
  senderIdentity: string;
  mxc: string;
  shortcode: string;
  body: string;
  emoji: string | null;
  emojiUrl: string | null;
  startedAtMs: number;
  expiresAtMs: number;
  isLocal: boolean;
}

export interface ActiveVoiceSoundboardContext {
  sessionId: string;
  clientId: string;
  roomId: string;
  isDeafened: boolean;
  localUserId?: string | null;
  localParticipantIdentity?: string | null;
  canPublishData?: boolean;
  soundboardPolicy?: RoomSoundboardPolicy | null;
  initialKeyShareCompleted?: boolean;
  hasNonMsc4577Peers?: boolean;
}

export interface ResolvedSoundMetadata {
  body: string;
  emoji: string | null;
  emojiUrl: string | null;
  volume: number;
  sha256: string | null;
  durationMs: number | null;
  matchedPack: SoundboardPack | null;
  matchedItem: SoundboardItem | null;
}

export interface TriggerSoundParams {
  clientId: string;
  roomId: string;
  mxc: string;
  shortcode: string;
  body?: string | null;
  emoji?: string | null;
  emojiUrl?: string | null;
  sha256?: string | null;
  volume?: number | null;
  durationMs?: number | null;
  activeVoice?: ActiveVoiceSoundboardContext | null;
  onLocalPlaybackError?: (error: unknown) => void;
}

export type SoundboardBridge = typeof defaultSoundboardBridge;

export interface CreateSoundboardStoreOptions {
  bridge?: SoundboardBridge;
  audioEngine?: Pick<
    SoundboardAudioEngine,
    | "playRemoteTrigger"
    | "stopPlay"
    | "stopSender"
    | "stopAll"
    | "clearCache"
    | "clearCacheByPrefix"
  > & Partial<
    Pick<SoundboardAudioEngine, "stopPreview" | "renderCompatPcm48kStereoI16">
  >;
  preferenceStore?: SoundboardAudioPreferenceStore;
  getActiveVoiceContext?: () => ActiveVoiceSoundboardContext | null;
  now?: () => number;
}

export interface SoundboardState {
  accountStateByClient: Record<string, AccountSoundboardState>;
  roomStateByKey: Record<string, RoomSoundboardState>;
  pickerCatalogByKey: Record<string, SoundboardPickerCatalog>;
  loadingAccountByClient: Record<string, boolean>;
  loadingRoomByKey: Record<string, boolean>;
  loadingPickerCatalogByKey: Record<string, boolean>;
  activeToasts: ActiveSoundboardToast[];

  resolveSoundMetadataFromPacks: (
    clientId: string,
    roomId: string,
    mxc: string,
    fallback?: {
      shortcode?: string;
      body?: string | null;
      emoji?: string | null;
      emojiUrl?: string | null;
      sha256?: string | null;
      volume?: number | null;
      durationMs?: number | null;
    },
  ) => ResolvedSoundMetadata;
  handleRemotePlayed: (
    event: VoipSoundboardPlayedPayload,
    activeVoice: ActiveVoiceSoundboardContext | null,
  ) => void;
  handleRemoteStopped: (
    event: VoipSoundboardStoppedPayload,
    activeVoice: ActiveVoiceSoundboardContext | null,
  ) => void;
  triggerSound: (params: TriggerSoundParams) => Promise<SoundboardTriggerResult>;
  stopSound: (
    clientId: string,
    roomId: string,
    playId: string,
  ) => Promise<SoundboardStopResult>;
  stopAllOwn: (
    clientId: string,
    roomId: string,
    activeVoice?: ActiveVoiceSoundboardContext | null,
  ) => Promise<SoundboardStopResult>;
  stopAllLocal: () => void;
  clearToasts: () => void;
  prefetchForVoiceRoom: (
    clientId: string,
    roomId: string,
  ) => Promise<SoundboardPrefetchResult>;

  loadAccountSoundboardState: (clientId: string) => Promise<AccountSoundboardState>;
  loadRoomSoundboardState: (
    clientId: string,
    roomId: string,
  ) => Promise<RoomSoundboardState>;
  loadPickerCatalog: (
    clientId: string,
    roomId: string,
    options?: { force?: boolean },
  ) => Promise<SoundboardPickerCatalog>;
  createPersonalPack: (
    clientId: string,
    displayName: string,
    packKey?: string | null,
    avatarBytes?: number[] | null,
    attribution?: string | null,
  ) => Promise<AccountSoundboardState>;
  updatePersonalPack: (
    clientId: string,
    packKey: string,
    displayName?: string | null,
    avatarBytes?: number[] | null,
    clearAvatar?: boolean | null,
    attribution?: string | null,
  ) => Promise<AccountSoundboardState>;
  deletePersonalPack: (
    clientId: string,
    packKey: string,
  ) => Promise<AccountSoundboardState>;
  addPersonalSound: (
    clientId: string,
    packKey: string,
    shortcode: string,
    body: string,
    audioBytes: number[],
    emoji?: string | null,
    emojiUrl?: string | null,
    volume?: number | null,
    durationMs?: number | null,
  ) => Promise<SoundboardPack>;
  updatePersonalSound: (
    clientId: string,
    packKey: string,
    shortcode: string,
    body?: string | null,
    audioBytes?: number[] | null,
    emoji?: string | null,
    clearEmoji?: boolean | null,
    emojiUrl?: string | null,
    clearEmojiUrl?: boolean | null,
    volume?: number | null,
    durationMs?: number | null,
  ) => Promise<SoundboardPack>;
  deletePersonalSound: (
    clientId: string,
    packKey: string,
    shortcode: string,
  ) => Promise<SoundboardPack>;
  subscribePack: (
    clientId: string,
    roomId: string,
    packKey: string,
  ) => Promise<SubscribedSoundboardPackRef[]>;
  unsubscribePack: (
    clientId: string,
    roomId: string,
    packKey: string,
  ) => Promise<SubscribedSoundboardPackRef[]>;
  setPreferences: (
    clientId: string,
    preferences: SoundboardPreferences,
  ) => Promise<SoundboardPreferences>;
  recreatePersonalVault: (
    clientId: string,
    purgeMissingRefs: boolean,
  ) => Promise<AccountSoundboardState>;
  sharePersonalPack: (
    clientId: string,
    packKey: string,
    inviteUserIds?: string[],
  ) => Promise<SharedSoundboardPackResult>;
  createRoomPack: (
    clientId: string,
    roomId: string,
    displayName: string,
    packKey?: string | null,
    avatarBytes?: number[] | null,
    attribution?: string | null,
  ) => Promise<RoomSoundboardState>;
  updateRoomPack: (
    clientId: string,
    roomId: string,
    packKey: string,
    displayName?: string | null,
    avatarBytes?: number[] | null,
    clearAvatar?: boolean | null,
    attribution?: string | null,
  ) => Promise<RoomSoundboardState>;
  deleteRoomPack: (
    clientId: string,
    roomId: string,
    packKey: string,
  ) => Promise<RoomSoundboardState>;
  addRoomSound: (
    clientId: string,
    roomId: string,
    packKey: string,
    shortcode: string,
    body: string,
    audioBytes: number[],
    emoji?: string | null,
    emojiUrl?: string | null,
    volume?: number | null,
    durationMs?: number | null,
    encryptAudio?: boolean | null,
  ) => Promise<SoundboardPack>;
  updateRoomSound: (
    clientId: string,
    roomId: string,
    packKey: string,
    shortcode: string,
    body?: string | null,
    audioBytes?: number[] | null,
    emoji?: string | null,
    clearEmoji?: boolean | null,
    emojiUrl?: string | null,
    clearEmojiUrl?: boolean | null,
    volume?: number | null,
    durationMs?: number | null,
    encryptAudio?: boolean | null,
  ) => Promise<SoundboardPack>;
  deleteRoomSound: (
    clientId: string,
    roomId: string,
    packKey: string,
    shortcode: string,
  ) => Promise<SoundboardPack>;
  setRoomPolicy: (
    clientId: string,
    roomId: string,
    policy: RoomSoundboardPolicy,
  ) => Promise<RoomSoundboardPolicy>;
  clearClient: (clientId: string) => void;
  reset: () => void;
}

export type SoundboardStore = UseBoundStore<StoreApi<SoundboardState>>;

export function soundboardRoomStateKey(clientId: string, roomId: string): string {
  return `${clientId}::${roomId}`;
}

function clampVolume01(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 1.0;
  return Math.min(1.0, Math.max(0.0, value));
}

function stripControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      continue;
    }
    out += value[i] ?? "";
  }
  return out;
}

function sanitizeDisplayBody(
  body: string | null | undefined,
  shortcode: string,
): string {
  if (typeof body === "string") {
    const cleaned = stripControlChars(body).trim().slice(0, 32).trim();
    if (cleaned.length > 0) return cleaned;
  }
  const cleanShortcode = stripControlChars(shortcode).trim().slice(0, 32).trim();
  return cleanShortcode || "sound";
}

function sanitizeEmoji(emoji: string | null | undefined): string | null {
  if (typeof emoji !== "string") return null;
  const cleaned = stripControlChars(emoji).trim();
  if (!cleaned) return null;
  return cleaned;
}

function clampToastDurationMs(durationMs: number | null | undefined): number {
  if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0) {
    return Math.min(
      SOUNDBOARD_TOAST_MAX_DURATION_MS,
      Math.max(SOUNDBOARD_TOAST_MIN_DURATION_MS, Math.round(durationMs)),
    );
  }
  return SOUNDBOARD_TOAST_DEFAULT_DURATION_MS;
}

function upsertPackInList(
  packs: readonly SoundboardPack[],
  updated: SoundboardPack,
): SoundboardPack[] {
  const index = packs.findIndex(
    (pack) => pack.room_id === updated.room_id && pack.pack_key === updated.pack_key,
  );
  if (index === -1) {
    return [...packs, updated];
  }
  const next = [...packs];
  next[index] = updated;
  return next;
}

function collectOrderedPacks(
  accountState: AccountSoundboardState | undefined,
  roomState: RoomSoundboardState | undefined,
): SoundboardPack[] {
  return [
    ...(roomState?.packs ?? []),
    ...(roomState?.parent_space_packs ?? []),
    ...(accountState?.personal_packs ?? []),
    ...(accountState?.subscribed_packs ?? []),
    ...(accountState?.builtin_packs ?? []),
  ];
}

function findPickerCatalogSound(
  pickerCatalog: SoundboardPickerCatalog | undefined,
  roomId: string,
  mxc: string,
): SoundboardPickerSound | null {
  if (!pickerCatalog) return null;
  for (const section of pickerCatalog.sections) {
    for (const sound of section.sounds) {
      if (
        sound.item.url === mxc
        && (!sound.item.has_encrypted_file || sound.room_id === roomId)
      ) {
        return sound;
      }
    }
    for (const roomGroup of section.rooms) {
      for (const sound of roomGroup.sounds) {
        if (
          sound.item.url === mxc
          && (!sound.item.has_encrypted_file || sound.room_id === roomId)
        ) {
          return sound;
        }
      }
    }
  }
  return null;
}

function resolvePackMetadata(
  accountState: AccountSoundboardState | undefined,
  roomState: RoomSoundboardState | undefined,
  pickerCatalog: SoundboardPickerCatalog | undefined,
  roomId: string,
  mxc: string,
  fallback?: {
    shortcode?: string;
    body?: string | null;
    emoji?: string | null;
    emojiUrl?: string | null;
    sha256?: string | null;
    volume?: number | null;
    durationMs?: number | null;
  },
): ResolvedSoundMetadata {
  const packs = collectOrderedPacks(accountState, roomState);
  let matchedPack: SoundboardPack | null = null;
  let matchedItem: SoundboardItem | null = null;
  let matchedCatalogSound: SoundboardPickerSound | null = null;

  for (const pack of packs) {
    const found = pack.sounds.find(
      (sound) =>
        sound.url === mxc
        && (!sound.has_encrypted_file || pack.room_id === roomId),
    );
    if (found) {
      matchedPack = pack;
      matchedItem = found;
      break;
    }
  }

  if (matchedItem === null) {
    matchedCatalogSound = findPickerCatalogSound(pickerCatalog, roomId, mxc);
    if (matchedCatalogSound !== null) {
      matchedItem = matchedCatalogSound.item;
    }
  }

  const shortcode = matchedItem?.shortcode ?? fallback?.shortcode ?? "";
  const body = sanitizeDisplayBody(
    matchedItem?.body ?? fallback?.body,
    shortcode,
  );
  const emoji = sanitizeEmoji(matchedItem?.emoji ?? fallback?.emoji);
  const emojiUrl = matchedItem?.emoji_url ?? fallback?.emojiUrl ?? null;
  const volume =
    matchedItem !== null
      ? clampVolume01(matchedItem.volume)
      : clampVolume01(fallback?.volume);
  const isTrustedLocalPack =
    (matchedPack !== null
      && (matchedPack.scope === "room" || matchedPack.scope === "parent_space"))
    || (matchedCatalogSound !== null
      && !matchedCatalogSound.is_external
      && (matchedCatalogSound.scope === "room"
        || matchedCatalogSound.scope === "parent_space"));
  const sha256 = isTrustedLocalPack
    ? (matchedItem?.sha256 ?? null)
    : (matchedItem?.sha256 ?? fallback?.sha256 ?? null);
  const durationMs = matchedItem?.duration_ms ?? fallback?.durationMs ?? null;

  return {
    body,
    emoji,
    emojiUrl,
    volume,
    sha256,
    durationMs,
    matchedPack,
    matchedItem,
  };
}

export function createSoundboardStore(
  options: CreateSoundboardStoreOptions = {},
): SoundboardStore {
  const bridge = options.bridge ?? defaultSoundboardBridge;
  const audioEngine = options.audioEngine ?? defaultSoundboardAudioEngine;
  const preferenceStore = options.preferenceStore ?? defaultPreferenceStore;
  const getActiveVoiceContext = options.getActiveVoiceContext;
  const now = options.now ?? (() => Date.now());

  const toastTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const toastTokens = new Map<string, number>();
  let nextToastToken = 0;
  const localTriggerNextSeqByRoom = new Map<string, number>();
  const localTriggerCommittedSeqByRoom = new Map<string, number>();
  let hasPendingLocalFallbackPlay = false;
  const clientGenerationById = new Map<string, number>();
  const inFlightAccountLoads = new Map<string, Promise<AccountSoundboardState>>();
  const inFlightRoomLoads = new Map<string, Promise<RoomSoundboardState>>();
  const inFlightPickerCatalogLoads = new Map<string, Promise<SoundboardPickerCatalog>>();
  const pickerCatalogRequestSeqByKey = new Map<string, number>();
  let resetGeneration = 0;

  function allocateLocalTriggerSeq(roomKey: string): number {
    const next = (localTriggerNextSeqByRoom.get(roomKey) ?? 0) + 1;
    localTriggerNextSeqByRoom.set(roomKey, next);
    return next;
  }

  function advanceLocalTriggerBarrier(roomKey: string): void {
    const barrier = allocateLocalTriggerSeq(roomKey);
    localTriggerCommittedSeqByRoom.set(roomKey, barrier);
  }

  function advanceAllLocalTriggerBarriers(): void {
    for (const roomKey of localTriggerNextSeqByRoom.keys()) {
      advanceLocalTriggerBarrier(roomKey);
    }
  }

  function captureClientGeneration(clientId: string): {
    clientGen: number;
    resetGen: number;
  } {
    return {
      clientGen: clientGenerationById.get(clientId) ?? 0,
      resetGen: resetGeneration,
    };
  }

  function isClientGenerationCurrent(
    clientId: string,
    token: { clientGen: number; resetGen: number },
  ): boolean {
    return (
      token.resetGen === resetGeneration
      && (clientGenerationById.get(clientId) ?? 0) === token.clientGen
    );
  }

  function bumpClientGeneration(clientId: string): void {
    clientGenerationById.set(
      clientId,
      (clientGenerationById.get(clientId) ?? 0) + 1,
    );
  }

  function clearToastTimer(playId: string): void {
    const timer = toastTimers.get(playId);
    if (timer !== undefined) {
      clearTimeout(timer);
      toastTimers.delete(playId);
    }
    toastTokens.delete(playId);
  }

  function clearAllToastTimers(): void {
    for (const timer of toastTimers.values()) {
      clearTimeout(timer);
    }
    toastTimers.clear();
    toastTokens.clear();
  }

  return create<SoundboardState>()((set, get) => {
    function removeToast(playId: string, expectedToken?: number): void {
      if (expectedToken !== undefined && toastTokens.get(playId) !== expectedToken) {
        return;
      }
      clearToastTimer(playId);
      set((state) => {
        if (!state.activeToasts.some((toast) => toast.playId === playId)) {
          return state;
        }
        return {
          activeToasts: state.activeToasts.filter((toast) => toast.playId !== playId),
        };
      });
    }

    function removeToastsForSender(
      senderUserId: string,
      options?: { includeLocalFallback?: boolean },
    ): void {
      set((state) => {
        const remaining: ActiveSoundboardToast[] = [];
        let changed = false;
        for (const toast of state.activeToasts) {
          if (
            toast.senderUserId === senderUserId
            || (options?.includeLocalFallback === true && toast.isLocal)
          ) {
            clearToastTimer(toast.playId);
            changed = true;
          } else {
            remaining.push(toast);
          }
        }
        return changed ? { activeToasts: remaining } : state;
      });
    }

    function addOrReplaceToast(
      toast: ActiveSoundboardToast,
      options?: { replaceLocalFallback?: boolean },
    ): number | null {
      const currentNow = now();
      const existingToast = get().activeToasts.find(
        (candidate) =>
          candidate.playId === toast.playId && candidate.expiresAtMs > currentNow,
      );
      if (existingToast && existingToast.senderUserId !== toast.senderUserId) {
        return null;
      }

      const shouldEvict = (existing: ActiveSoundboardToast): boolean => {
        if (existing.playId === toast.playId) {
          return true;
        }
        if (
          existing.clientId !== toast.clientId
          || existing.sessionId !== toast.sessionId
          || existing.roomId !== toast.roomId
        ) {
          return false;
        }
        if (existing.senderUserId === toast.senderUserId) {
          return true;
        }
        return (toast.isLocal || options?.replaceLocalFallback === true) && existing.isLocal;
      };

      const token = (nextToastToken += 1);
      clearToastTimer(toast.playId);
      set((state) => {
        const remaining: ActiveSoundboardToast[] = [];
        for (const existing of state.activeToasts) {
          if (shouldEvict(existing)) {
            clearToastTimer(existing.playId);
          } else {
            remaining.push(existing);
          }
        }
        remaining.push(toast);
        return { activeToasts: remaining };
      });

      const durationMs = Math.min(
        SOUNDBOARD_TOAST_MAX_DURATION_MS,
        Math.max(1, toast.expiresAtMs - toast.startedAtMs),
      );
      toastTokens.set(toast.playId, token);
      const timer = setTimeout(() => {
        removeToast(toast.playId, token);
      }, durationMs);
      toastTimers.set(toast.playId, timer);

      return token;
    }

    function upsertPersonalPackInStore(
      clientId: string,
      updatedPack: SoundboardPack,
    ): void {
      set((state) => {
        const existing = state.accountStateByClient[clientId];
        if (!existing) return state;
        return {
          accountStateByClient: {
            ...state.accountStateByClient,
            [clientId]: {
              ...existing,
              personal_packs: upsertPackInList(existing.personal_packs, updatedPack),
            },
          },
        };
      });
    }

    function upsertRoomPackInStore(
      clientId: string,
      roomId: string,
      updatedPack: SoundboardPack,
    ): void {
      const key = soundboardRoomStateKey(clientId, roomId);
      set((state) => {
        const existing = state.roomStateByKey[key];
        if (!existing) return state;
        return {
          roomStateByKey: {
            ...state.roomStateByKey,
            [key]: {
              ...existing,
              packs: upsertPackInList(existing.packs, updatedPack),
            },
          },
        };
      });
    }

    function invalidatePickerCatalogsForClient(clientId: string): void {
      const prefix = `${clientId}::`;
      for (const key of inFlightPickerCatalogLoads.keys()) {
        if (key.startsWith(prefix)) {
          inFlightPickerCatalogLoads.delete(key);
        }
      }
      for (const [key, seq] of pickerCatalogRequestSeqByKey.entries()) {
        if (key.startsWith(prefix)) {
          pickerCatalogRequestSeqByKey.set(key, seq + 1);
        }
      }
      set((state) => {
        let changed = false;
        const nextCatalogs: Record<string, SoundboardPickerCatalog> = {};
        for (const [key, value] of Object.entries(state.pickerCatalogByKey)) {
          if (key.startsWith(prefix)) {
            changed = true;
          } else {
            nextCatalogs[key] = value;
          }
        }
        const nextLoading: Record<string, boolean> = {};
        for (const [key, value] of Object.entries(state.loadingPickerCatalogByKey)) {
          if (key.startsWith(prefix)) {
            changed = true;
          } else {
            nextLoading[key] = value;
          }
        }
        if (!changed) return state;
        return {
          pickerCatalogByKey: nextCatalogs,
          loadingPickerCatalogByKey: nextLoading,
        };
      });
    }

    return {
      accountStateByClient: {},
      roomStateByKey: {},
      pickerCatalogByKey: {},
      loadingAccountByClient: {},
      loadingRoomByKey: {},
      loadingPickerCatalogByKey: {},
      activeToasts: [],

      resolveSoundMetadataFromPacks: (clientId, roomId, mxc, fallback) => {
        const state = get();
        const key = soundboardRoomStateKey(clientId, roomId);
        return resolvePackMetadata(
          state.accountStateByClient[clientId],
          state.roomStateByKey[key],
          state.pickerCatalogByKey[key],
          roomId,
          mxc,
          fallback,
        );
      },

      handleRemotePlayed: (event, activeVoice) => {
        if (!activeVoice || activeVoice.sessionId !== event.session_id) {
          return;
        }
        if (activeVoice.isDeafened) {
          return;
        }

        const startedAtMs = now();
        if (
          Number.isFinite(event.received_at_ms)
          && startedAtMs - event.received_at_ms > SOUNDBOARD_STALE_TRIGGER_MS
        ) {
          return;
        }

        const resolved = get().resolveSoundMetadataFromPacks(
          activeVoice.clientId,
          activeVoice.roomId,
          event.mxc,
          {
            shortcode: event.shortcode,
            body: event.body,
            emoji: event.emoji ?? null,
            sha256: event.sha256 ?? null,
            volume: event.volume,
          },
        );

        const collidingToast = get().activeToasts.find(
          (toast) =>
            toast.playId === event.play_id && toast.expiresAtMs > startedAtMs,
        );
        if (collidingToast && collidingToast.senderUserId !== event.sender_user_id) {
          return;
        }

        const isOwnSecondDevice =
          typeof activeVoice.localUserId === "string"
          && activeVoice.localUserId.length > 0
          && activeVoice.localUserId === event.sender_user_id;
        const durationMs = clampToastDurationMs(resolved.durationMs);
        const toastToken = addOrReplaceToast(
          {
            playId: event.play_id,
            clientId: activeVoice.clientId,
            sessionId: event.session_id,
            roomId: event.room_id,
            senderUserId: event.sender_user_id,
            senderIdentity: event.sender_identity,
            mxc: event.mxc,
            shortcode: event.shortcode,
            body: resolved.body,
            emoji: resolved.emoji,
            emojiUrl: resolved.emojiUrl,
            startedAtMs,
            expiresAtMs: startedAtMs + durationMs,
            isLocal: false,
          },
          { replaceLocalFallback: isOwnSecondDevice },
        );
        if (toastToken === null) {
          return;
        }

        if (isOwnSecondDevice && hasPendingLocalFallbackPlay) {
          hasPendingLocalFallbackPlay = false;
          audioEngine.stopSender("__local__");
        }

        const shouldSuppress = () => {
          const liveVoice = getActiveVoiceContext ? getActiveVoiceContext() : activeVoice;
          if (
            !liveVoice
            || liveVoice.sessionId !== event.session_id
            || liveVoice.isDeafened
          ) {
            return true;
          }
          const prefs = preferenceStore.getState();
          if (prefs.isMuted || prefs.masterVolume <= 0) {
            return true;
          }
          return prefs.isSenderMuted(activeVoice.clientId, event.sender_user_id);
        };

        void audioEngine
          .playRemoteTrigger({
            playId: event.play_id,
            senderUserId: event.sender_user_id,
            source: {
              accountId: activeVoice.clientId,
              mxc: event.mxc,
              sha256: resolved.sha256,
              roomId: activeVoice.roomId,
            },
            cacheKey: soundboardDecodedCacheKey(
              activeVoice.clientId,
              event.mxc,
              resolved.sha256,
              activeVoice.roomId,
            ),
            volume: resolved.volume,
            receivedAtMs: event.received_at_ms,
            shouldSuppress,
            onEnded: () => removeToast(event.play_id, toastToken),
          })
          .then((outcome) => {
            if (outcome.status === "stale" || outcome.status === "stopped") {
              removeToast(event.play_id, toastToken);
            }
          })
          .catch((error) => {
            removeToast(event.play_id, toastToken);
            console.warn("[soundboard-store] Remote sound playback failed", {
              playId: event.play_id,
              error,
            });
          });
      },

      handleRemoteStopped: (event, activeVoice) => {
        if (!activeVoice || activeVoice.sessionId !== event.session_id) {
          return;
        }
        if (event.all_for_sender) {
          const isOwnSender =
            typeof activeVoice.localUserId === "string"
            && activeVoice.localUserId.length > 0
            && activeVoice.localUserId === event.sender_user_id;
          audioEngine.stopSender(event.sender_user_id);
          if (isOwnSender && hasPendingLocalFallbackPlay) {
            hasPendingLocalFallbackPlay = false;
            audioEngine.stopSender("__local__");
          }
          removeToastsForSender(event.sender_user_id, {
            includeLocalFallback: isOwnSender,
          });
          return;
        }
        if (event.play_id) {
          audioEngine.stopPlay(event.play_id);
          removeToast(event.play_id);
        }
      },

      triggerSound: async (params) => {
        audioEngine.stopPreview?.();
        const gen = captureClientGeneration(params.clientId);
        const roomKey = soundboardRoomStateKey(params.clientId, params.roomId);
        const triggerSeq = allocateLocalTriggerSeq(roomKey);
        const resolved = get().resolveSoundMetadataFromPacks(
          params.clientId,
          params.roomId,
          params.mxc,
          {
            shortcode: params.shortcode,
            body: params.body,
            emoji: params.emoji,
            emojiUrl: params.emojiUrl,
            sha256: params.sha256,
            volume: params.volume,
            durationMs: params.durationMs,
          },
        );

        const preTriggerVoice = getActiveVoiceContext
          ? getActiveVoiceContext()
          : (params.activeVoice ?? null);
        let compatPcmBase64: string | null = null;
        if (
          preferenceStore.getState().legacyCompatFallbackEnabled === true
          && preTriggerVoice?.hasNonMsc4577Peers === true
          && typeof audioEngine.renderCompatPcm48kStereoI16 === "function"
        ) {
          try {
            const pcmBytes = await audioEngine.renderCompatPcm48kStereoI16(
              {
                accountId: params.clientId,
                mxc: params.mxc,
                sha256: params.sha256 ?? resolved.sha256,
                roomId: params.roomId,
              },
              soundboardDecodedCacheKey(
                params.clientId,
                params.mxc,
                params.sha256 ?? resolved.sha256,
                params.roomId,
              ),
              params.volume ?? resolved.volume,
            );
            if (pcmBytes && pcmBytes.byteLength > 0) {
              compatPcmBase64 = encodeBytesToBase64(pcmBytes);
            }
          } catch (error) {
            console.warn(
              "[soundboard-store] Legacy compat PCM render failed; sending MSC4577 trigger only",
              { error },
            );
          }
          if (
            !isClientGenerationCurrent(params.clientId, gen)
            || (localTriggerCommittedSeqByRoom.get(roomKey) ?? 0) >= triggerSeq
          ) {
            return { play_id: "" };
          }
        }

        const triggerBody = params.body ?? resolved.body;
        const triggerEmoji = params.emoji ?? resolved.emoji;
        const triggerSha256 = params.sha256 ?? resolved.sha256;
        const triggerVolume = params.volume ?? resolved.volume;
        const result: SoundboardTriggerResult =
          compatPcmBase64 !== null
            ? await bridge.triggerRoomVoiceSoundboard(
                params.clientId,
                params.roomId,
                params.mxc,
                params.shortcode,
                triggerBody,
                triggerEmoji,
                triggerSha256,
                triggerVolume,
                compatPcmBase64,
              )
            : await bridge.triggerRoomVoiceSoundboard(
                params.clientId,
                params.roomId,
                params.mxc,
                params.shortcode,
                triggerBody,
                triggerEmoji,
                triggerSha256,
                triggerVolume,
              );

        if (
          !result.play_id
          || !isClientGenerationCurrent(params.clientId, gen)
          || (localTriggerCommittedSeqByRoom.get(roomKey) ?? 0) >= triggerSeq
        ) {
          return result;
        }
        localTriggerCommittedSeqByRoom.set(roomKey, triggerSeq);

        const activeVoice = getActiveVoiceContext
          ? getActiveVoiceContext()
          : (params.activeVoice ?? null);
        if (
          !activeVoice
          || activeVoice.clientId !== params.clientId
          || activeVoice.roomId !== params.roomId
        ) {
          return result;
        }

        const isDeafened = activeVoice.isDeafened === true;
        const localUserId = activeVoice.localUserId ?? "__local__";
        const localIdentity =
          activeVoice.localParticipantIdentity ?? localUserId;

        if (localUserId === "__local__") {
          hasPendingLocalFallbackPlay = true;
        } else if (hasPendingLocalFallbackPlay) {
          hasPendingLocalFallbackPlay = false;
          audioEngine.stopSender("__local__");
        }

        let toastToken: number | null = null;
        if (!isDeafened) {
          const startedAtMs = now();
          const durationMs = clampToastDurationMs(resolved.durationMs);
          toastToken = addOrReplaceToast({
            playId: result.play_id,
            clientId: params.clientId,
            sessionId: activeVoice.sessionId,
            roomId: params.roomId,
            senderUserId: localUserId,
            senderIdentity: localIdentity,
            mxc: params.mxc,
            shortcode: params.shortcode,
            body: resolved.body,
            emoji: resolved.emoji,
            emojiUrl: resolved.emojiUrl,
            startedAtMs,
            expiresAtMs: startedAtMs + durationMs,
            isLocal: true,
          });
        }

        const shouldSuppress = () => {
          const liveVoice = getActiveVoiceContext
            ? getActiveVoiceContext()
            : activeVoice;
          if (
            !liveVoice
            || liveVoice.sessionId !== activeVoice.sessionId
            || liveVoice.clientId !== params.clientId
            || liveVoice.roomId !== params.roomId
            || liveVoice.isDeafened
          ) {
            return true;
          }
          const prefs = preferenceStore.getState();
          return prefs.isMuted || prefs.masterVolume <= 0;
        };

        const clearLocalToast = () => {
          if (toastToken !== null) {
            removeToast(result.play_id, toastToken);
          }
        };

        void audioEngine
          .playRemoteTrigger({
            playId: result.play_id,
            senderUserId: localUserId,
            source: {
              accountId: params.clientId,
              mxc: params.mxc,
              sha256: resolved.sha256,
              roomId: params.roomId,
            },
            cacheKey: soundboardDecodedCacheKey(
              params.clientId,
              params.mxc,
              resolved.sha256,
              params.roomId,
            ),
            volume: resolved.volume,
            receivedAtMs: now(),
            maxStaleMs: null,
            shouldSuppress,
            onEnded: clearLocalToast,
          })
          .then((outcome) => {
            if (outcome.status === "stale" || outcome.status === "stopped") {
              clearLocalToast();
            }
          })
          .catch((error) => {
            clearLocalToast();
            if (
              !isClientGenerationCurrent(params.clientId, gen)
              || (localTriggerCommittedSeqByRoom.get(roomKey) ?? 0) > triggerSeq
            ) {
              return;
            }
            console.warn("[soundboard-store] Local self-echo playback failed", {
              playId: result.play_id,
              error,
            });
            params.onLocalPlaybackError?.(error);
          });

        return result;
      },

      stopSound: async (clientId, roomId, playId) => {
        audioEngine.stopPlay(playId);
        removeToast(playId);
        return bridge.stopRoomVoiceSoundboard(clientId, roomId, playId, null);
      },

      stopAllOwn: async (clientId, roomId, providedVoice) => {
        advanceLocalTriggerBarrier(soundboardRoomStateKey(clientId, roomId));
        hasPendingLocalFallbackPlay = false;
        const activeVoice = providedVoice ?? getActiveVoiceContext?.() ?? null;
        const localUserId = activeVoice?.localUserId;
        if (localUserId) {
          audioEngine.stopSender(localUserId);
        }
        audioEngine.stopSender("__local__");

        set((state) => {
          const remaining: ActiveSoundboardToast[] = [];
          let changed = false;
          for (const toast of state.activeToasts) {
            if (
              toast.isLocal
              || (localUserId && toast.senderUserId === localUserId)
            ) {
              clearToastTimer(toast.playId);
              changed = true;
            } else {
              remaining.push(toast);
            }
          }
          return changed ? { activeToasts: remaining } : state;
        });

        return bridge.stopRoomVoiceSoundboard(clientId, roomId, null, true);
      },

      stopAllLocal: () => {
        advanceAllLocalTriggerBarriers();
        hasPendingLocalFallbackPlay = false;
        audioEngine.stopAll();
        clearAllToastTimers();
        set({ activeToasts: [] });
      },

      clearToasts: () => {
        clearAllToastTimers();
        set({ activeToasts: [] });
      },

      prefetchForVoiceRoom: async (clientId, roomId) => {
        const gen = captureClientGeneration(clientId);
        const isPrefetchPermitted = () => {
          if (!isClientGenerationCurrent(clientId, gen)) {
            return false;
          }
          const prefs = preferenceStore.getState();
          if (prefs.isMuted || prefs.masterVolume <= 0) {
            return false;
          }
          if (getActiveVoiceContext) {
            const liveVoice = getActiveVoiceContext();
            if (
              !liveVoice
              || liveVoice.isDeafened
              || liveVoice.clientId !== clientId
              || liveVoice.roomId !== roomId
            ) {
              return false;
            }
          }
          return true;
        };

        if (!isPrefetchPermitted()) {
          return { queued: 0 };
        }

        const [roomResult, accountResult] = await Promise.allSettled([
          get().loadRoomSoundboardState(clientId, roomId),
          get().loadAccountSoundboardState(clientId),
        ]);

        if (!isPrefetchPermitted()) {
          return { queued: 0 };
        }

        const roomState =
          roomResult.status === "fulfilled"
            ? roomResult.value
            : get().roomStateByKey[soundboardRoomStateKey(clientId, roomId)];
        if (roomState?.policy.enabled === false) {
          return { queued: 0 };
        }

        const accountState =
          accountResult.status === "fulfilled"
            ? accountResult.value
            : get().accountStateByClient[clientId];

        const dedupedByMxc = new Map<string, SoundboardPrefetchItem>();
        const addItem = (item: SoundboardItem) => {
          // Strict-E2EE room clips are decrypted RAM-only and built-in clips are bundled locally;
          // neither should ever enter homeserver disk prefetch.
          if (
            item.has_encrypted_file
            || item.url.startsWith(BUILTIN_SOUNDBOARD_MXC_PREFIX)
          ) {
            return;
          }
          const existing = dedupedByMxc.get(item.url);
          if (!existing || (!existing.sha256 && item.sha256)) {
            dedupedByMxc.set(item.url, {
              mxc: item.url,
              sha256: item.sha256 ?? null,
            });
          }
        };

        for (const pack of roomState?.packs ?? []) {
          for (const sound of pack.sounds) addItem(sound);
        }
        for (const pack of roomState?.parent_space_packs ?? []) {
          for (const sound of pack.sounds) addItem(sound);
        }

        const favorites = accountState?.preferences.favorites ?? [];
        if (favorites.length > 0) {
          const allPacks = collectOrderedPacks(accountState, roomState);
          for (const fav of favorites) {
            const pack = allPacks.find(
              (candidate) =>
                candidate.room_id === fav.room_id
                && candidate.pack_key === fav.pack_key,
            );
            const sound = pack?.sounds.find(
              (candidate) => candidate.shortcode === fav.shortcode,
            );
            if (sound) addItem(sound);
          }
        }

        const items = Array.from(dedupedByMxc.values());
        if (items.length === 0) {
          return { queued: 0 };
        }

        try {
          return await bridge.prefetchSoundboardPack(clientId, items);
        } catch (error) {
          console.debug("[soundboard-store] Background prefetch failed", {
            clientId,
            roomId,
            error,
          });
          return { queued: 0 };
        }
      },

      loadAccountSoundboardState: (clientId) => {
        const existing = inFlightAccountLoads.get(clientId);
        if (existing) {
          return existing;
        }
        const gen = captureClientGeneration(clientId);
        set((state) => ({
          loadingAccountByClient: {
            ...state.loadingAccountByClient,
            [clientId]: true,
          },
        }));
        let loadPromise: Promise<AccountSoundboardState> | null = null;
        const promise = (async () => {
          try {
            const accountState = await bridge.getAccountSoundboardState(clientId);
            if (isClientGenerationCurrent(clientId, gen)) {
              set((state) => ({
                accountStateByClient: {
                  ...state.accountStateByClient,
                  [clientId]: accountState,
                },
              }));
            }
            return accountState;
          } finally {
            if (inFlightAccountLoads.get(clientId) === loadPromise) {
              inFlightAccountLoads.delete(clientId);
            }
            if (isClientGenerationCurrent(clientId, gen)) {
              set((state) => ({
                loadingAccountByClient: {
                  ...state.loadingAccountByClient,
                  [clientId]: false,
                },
              }));
            }
          }
        })();
        loadPromise = promise;
        inFlightAccountLoads.set(clientId, promise);
        return promise;
      },

      loadRoomSoundboardState: (clientId, roomId) => {
        const key = soundboardRoomStateKey(clientId, roomId);
        const existing = inFlightRoomLoads.get(key);
        if (existing) {
          return existing;
        }
        const gen = captureClientGeneration(clientId);
        set((state) => ({
          loadingRoomByKey: {
            ...state.loadingRoomByKey,
            [key]: true,
          },
        }));
        let loadPromise: Promise<RoomSoundboardState> | null = null;
        const promise = (async () => {
          try {
            const roomState = await bridge.getRoomSoundboardState(clientId, roomId);
            if (isClientGenerationCurrent(clientId, gen)) {
              set((state) => ({
                roomStateByKey: {
                  ...state.roomStateByKey,
                  [key]: roomState,
                },
              }));
            }
            return roomState;
          } finally {
            if (inFlightRoomLoads.get(key) === loadPromise) {
              inFlightRoomLoads.delete(key);
            }
            if (isClientGenerationCurrent(clientId, gen)) {
              set((state) => ({
                loadingRoomByKey: {
                  ...state.loadingRoomByKey,
                  [key]: false,
                },
              }));
            }
          }
        })();
        loadPromise = promise;
        inFlightRoomLoads.set(key, promise);
        return promise;
      },

      loadPickerCatalog: (clientId, roomId, options) => {
        const key = soundboardRoomStateKey(clientId, roomId);
        const force = options?.force === true;
        if (!force) {
          const existing = inFlightPickerCatalogLoads.get(key);
          if (existing) {
            return existing;
          }
        }
        const gen = captureClientGeneration(clientId);
        const requestSeq = (pickerCatalogRequestSeqByKey.get(key) ?? 0) + 1;
        pickerCatalogRequestSeqByKey.set(key, requestSeq);
        set((state) => ({
          loadingPickerCatalogByKey: {
            ...state.loadingPickerCatalogByKey,
            [key]: true,
          },
        }));
        let loadPromise: Promise<SoundboardPickerCatalog> | null = null;
        const promise = (async () => {
          try {
            const catalog = await bridge.getSoundboardPickerCatalog(clientId, roomId);
            if (
              isClientGenerationCurrent(clientId, gen)
              && pickerCatalogRequestSeqByKey.get(key) === requestSeq
            ) {
              set((state) => ({
                pickerCatalogByKey: {
                  ...state.pickerCatalogByKey,
                  [key]: catalog,
                },
              }));
            }
            return catalog;
          } finally {
            if (inFlightPickerCatalogLoads.get(key) === loadPromise) {
              inFlightPickerCatalogLoads.delete(key);
            }
            if (
              isClientGenerationCurrent(clientId, gen)
              && pickerCatalogRequestSeqByKey.get(key) === requestSeq
            ) {
              set((state) => ({
                loadingPickerCatalogByKey: {
                  ...state.loadingPickerCatalogByKey,
                  [key]: false,
                },
              }));
            }
          }
        })();
        loadPromise = promise;
        inFlightPickerCatalogLoads.set(key, promise);
        return promise;
      },

      createPersonalPack: async (
        clientId,
        displayName,
        packKey = null,
        avatarBytes = null,
        attribution = null,
      ) => {
        const gen = captureClientGeneration(clientId);
        const updated = await bridge.createPersonalSoundboardPack(
          clientId,
          displayName,
          packKey,
          avatarBytes,
          attribution,
        );
        if (isClientGenerationCurrent(clientId, gen)) {
          set((state) => ({
            accountStateByClient: {
              ...state.accountStateByClient,
              [clientId]: updated,
            },
          }));
          invalidatePickerCatalogsForClient(clientId);
        }
        return updated;
      },

      updatePersonalPack: async (
        clientId,
        packKey,
        displayName = null,
        avatarBytes = null,
        clearAvatar = null,
        attribution = null,
      ) => {
        const gen = captureClientGeneration(clientId);
        const updated = await bridge.updatePersonalSoundboardPack(
          clientId,
          packKey,
          displayName,
          avatarBytes,
          clearAvatar,
          attribution,
        );
        if (isClientGenerationCurrent(clientId, gen)) {
          set((state) => ({
            accountStateByClient: {
              ...state.accountStateByClient,
              [clientId]: updated,
            },
          }));
          invalidatePickerCatalogsForClient(clientId);
        }
        return updated;
      },

      deletePersonalPack: async (clientId, packKey) => {
        const gen = captureClientGeneration(clientId);
        const updated = await bridge.deletePersonalSoundboardPack(clientId, packKey);
        if (isClientGenerationCurrent(clientId, gen)) {
          set((state) => ({
            accountStateByClient: {
              ...state.accountStateByClient,
              [clientId]: updated,
            },
          }));
          invalidatePickerCatalogsForClient(clientId);
        }
        return updated;
      },

      addPersonalSound: async (
        clientId,
        packKey,
        shortcode,
        body,
        audioBytes,
        emoji = null,
        emojiUrl = null,
        volume = null,
        durationMs = null,
      ) => {
        const gen = captureClientGeneration(clientId);
        const updatedPack = await bridge.addPersonalSoundboardSound(
          clientId,
          packKey,
          shortcode,
          body,
          audioBytes,
          emoji,
          emojiUrl,
          volume,
          durationMs,
        );
        if (isClientGenerationCurrent(clientId, gen)) {
          upsertPersonalPackInStore(clientId, updatedPack);
          invalidatePickerCatalogsForClient(clientId);
        }
        return updatedPack;
      },

      updatePersonalSound: async (
        clientId,
        packKey,
        shortcode,
        body = null,
        audioBytes = null,
        emoji = null,
        clearEmoji = null,
        emojiUrl = null,
        clearEmojiUrl = null,
        volume = null,
        durationMs = null,
      ) => {
        const gen = captureClientGeneration(clientId);
        const updatedPack = await bridge.updatePersonalSoundboardSound(
          clientId,
          packKey,
          shortcode,
          body,
          audioBytes,
          emoji,
          clearEmoji,
          emojiUrl,
          clearEmojiUrl,
          volume,
          durationMs,
        );
        if (isClientGenerationCurrent(clientId, gen)) {
          upsertPersonalPackInStore(clientId, updatedPack);
          invalidatePickerCatalogsForClient(clientId);
        }
        return updatedPack;
      },

      deletePersonalSound: async (clientId, packKey, shortcode) => {
        const gen = captureClientGeneration(clientId);
        const updatedPack = await bridge.deletePersonalSoundboardSound(
          clientId,
          packKey,
          shortcode,
        );
        if (isClientGenerationCurrent(clientId, gen)) {
          upsertPersonalPackInStore(clientId, updatedPack);
          invalidatePickerCatalogsForClient(clientId);
        }
        return updatedPack;
      },

      subscribePack: async (clientId, roomId, packKey) => {
        const gen = captureClientGeneration(clientId);
        const refs = await bridge.subscribeSoundboardPack(clientId, roomId, packKey);
        if (isClientGenerationCurrent(clientId, gen)) {
          set((state) => {
            const existing = state.accountStateByClient[clientId];
            if (!existing) return state;
            return {
              accountStateByClient: {
                ...state.accountStateByClient,
                [clientId]: {
                  ...existing,
                  subscribed_refs: refs,
                },
              },
            };
          });
          invalidatePickerCatalogsForClient(clientId);
          void get().loadAccountSoundboardState(clientId).catch(() => undefined);
        }
        return refs;
      },

      unsubscribePack: async (clientId, roomId, packKey) => {
        const gen = captureClientGeneration(clientId);
        const refs = await bridge.unsubscribeSoundboardPack(clientId, roomId, packKey);
        if (isClientGenerationCurrent(clientId, gen)) {
          set((state) => {
            const existing = state.accountStateByClient[clientId];
            if (!existing) return state;
            return {
              accountStateByClient: {
                ...state.accountStateByClient,
                [clientId]: {
                  ...existing,
                  subscribed_refs: refs,
                  subscribed_packs: existing.subscribed_packs.filter(
                    (pack) => !(pack.room_id === roomId && pack.pack_key === packKey),
                  ),
                },
              },
            };
          });
          invalidatePickerCatalogsForClient(clientId);
        }
        return refs;
      },

      setPreferences: async (clientId, preferences) => {
        const gen = captureClientGeneration(clientId);
        const saved = await bridge.setSoundboardPreferences(clientId, preferences);
        if (isClientGenerationCurrent(clientId, gen)) {
          set((state) => {
            const existing = state.accountStateByClient[clientId];
            if (!existing) return state;
            return {
              accountStateByClient: {
                ...state.accountStateByClient,
                [clientId]: {
                  ...existing,
                  preferences: saved,
                },
              },
            };
          });
        }
        return saved;
      },

      recreatePersonalVault: async (clientId, purgeMissingRefs) => {
        const gen = captureClientGeneration(clientId);
        const updated = await bridge.recreatePersonalSoundboardVault(
          clientId,
          purgeMissingRefs,
        );
        if (isClientGenerationCurrent(clientId, gen)) {
          set((state) => ({
            accountStateByClient: {
              ...state.accountStateByClient,
              [clientId]: updated,
            },
          }));
          invalidatePickerCatalogsForClient(clientId);
        }
        return updated;
      },

      sharePersonalPack: async (clientId, packKey, inviteUserIds = []) => {
        const gen = captureClientGeneration(clientId);
        const result = await bridge.sharePersonalSoundboardPack(
          clientId,
          packKey,
          inviteUserIds,
        );
        if (isClientGenerationCurrent(clientId, gen)) {
          void get().loadAccountSoundboardState(clientId).catch(() => undefined);
        }
        return result;
      },

      createRoomPack: async (
        clientId,
        roomId,
        displayName,
        packKey = null,
        avatarBytes = null,
        attribution = null,
      ) => {
        const gen = captureClientGeneration(clientId);
        const updated = await bridge.createRoomSoundboardPack(
          clientId,
          roomId,
          displayName,
          packKey,
          avatarBytes,
          attribution,
        );
        if (isClientGenerationCurrent(clientId, gen)) {
          const key = soundboardRoomStateKey(clientId, roomId);
          set((state) => ({
            roomStateByKey: {
              ...state.roomStateByKey,
              [key]: updated,
            },
          }));
          invalidatePickerCatalogsForClient(clientId);
        }
        return updated;
      },

      updateRoomPack: async (
        clientId,
        roomId,
        packKey,
        displayName = null,
        avatarBytes = null,
        clearAvatar = null,
        attribution = null,
      ) => {
        const gen = captureClientGeneration(clientId);
        const updated = await bridge.updateRoomSoundboardPack(
          clientId,
          roomId,
          packKey,
          displayName,
          avatarBytes,
          clearAvatar,
          attribution,
        );
        if (isClientGenerationCurrent(clientId, gen)) {
          const key = soundboardRoomStateKey(clientId, roomId);
          set((state) => ({
            roomStateByKey: {
              ...state.roomStateByKey,
              [key]: updated,
            },
          }));
          invalidatePickerCatalogsForClient(clientId);
        }
        return updated;
      },

      deleteRoomPack: async (clientId, roomId, packKey) => {
        const gen = captureClientGeneration(clientId);
        const updated = await bridge.deleteRoomSoundboardPack(
          clientId,
          roomId,
          packKey,
        );
        if (isClientGenerationCurrent(clientId, gen)) {
          const key = soundboardRoomStateKey(clientId, roomId);
          set((state) => ({
            roomStateByKey: {
              ...state.roomStateByKey,
              [key]: updated,
            },
          }));
          invalidatePickerCatalogsForClient(clientId);
        }
        return updated;
      },

      addRoomSound: async (
        clientId,
        roomId,
        packKey,
        shortcode,
        body,
        audioBytes,
        emoji = null,
        emojiUrl = null,
        volume = null,
        durationMs = null,
        encryptAudio = null,
      ) => {
        const gen = captureClientGeneration(clientId);
        const updatedPack = await bridge.addRoomSoundboardSound(
          clientId,
          roomId,
          packKey,
          shortcode,
          body,
          audioBytes,
          emoji,
          emojiUrl,
          volume,
          durationMs,
          encryptAudio,
        );
        if (isClientGenerationCurrent(clientId, gen)) {
          upsertRoomPackInStore(clientId, roomId, updatedPack);
          invalidatePickerCatalogsForClient(clientId);
        }
        return updatedPack;
      },

      updateRoomSound: async (
        clientId,
        roomId,
        packKey,
        shortcode,
        body = null,
        audioBytes = null,
        emoji = null,
        clearEmoji = null,
        emojiUrl = null,
        clearEmojiUrl = null,
        volume = null,
        durationMs = null,
        encryptAudio = null,
      ) => {
        const gen = captureClientGeneration(clientId);
        const updatedPack = await bridge.updateRoomSoundboardSound(
          clientId,
          roomId,
          packKey,
          shortcode,
          body,
          audioBytes,
          emoji,
          clearEmoji,
          emojiUrl,
          clearEmojiUrl,
          volume,
          durationMs,
          encryptAudio,
        );
        if (isClientGenerationCurrent(clientId, gen)) {
          upsertRoomPackInStore(clientId, roomId, updatedPack);
          invalidatePickerCatalogsForClient(clientId);
        }
        return updatedPack;
      },

      deleteRoomSound: async (clientId, roomId, packKey, shortcode) => {
        const gen = captureClientGeneration(clientId);
        const updatedPack = await bridge.deleteRoomSoundboardSound(
          clientId,
          roomId,
          packKey,
          shortcode,
        );
        if (isClientGenerationCurrent(clientId, gen)) {
          upsertRoomPackInStore(clientId, roomId, updatedPack);
          invalidatePickerCatalogsForClient(clientId);
        }
        return updatedPack;
      },

      setRoomPolicy: async (clientId, roomId, policy) => {
        const gen = captureClientGeneration(clientId);
        const saved = await bridge.setRoomSoundboardPolicy(clientId, roomId, policy);
        if (isClientGenerationCurrent(clientId, gen)) {
          const key = soundboardRoomStateKey(clientId, roomId);
          set((state) => {
            const existing = state.roomStateByKey[key];
            if (!existing) return state;
            return {
              roomStateByKey: {
                ...state.roomStateByKey,
                [key]: {
                  ...existing,
                  policy: saved,
                },
              },
            };
          });
        }
        return saved;
      },

      clearClient: (clientId) => {
        bumpClientGeneration(clientId);
        inFlightAccountLoads.delete(clientId);
        const prefix = `${clientId}::`;
        for (const key of inFlightRoomLoads.keys()) {
          if (key.startsWith(prefix)) {
            inFlightRoomLoads.delete(key);
          }
        }
        for (const key of inFlightPickerCatalogLoads.keys()) {
          if (key.startsWith(prefix)) {
            inFlightPickerCatalogLoads.delete(key);
          }
        }
        for (const key of pickerCatalogRequestSeqByKey.keys()) {
          if (key.startsWith(prefix)) {
            pickerCatalogRequestSeqByKey.delete(key);
          }
        }
        for (const key of localTriggerNextSeqByRoom.keys()) {
          if (key.startsWith(prefix)) {
            localTriggerNextSeqByRoom.delete(key);
          }
        }
        for (const key of localTriggerCommittedSeqByRoom.keys()) {
          if (key.startsWith(prefix)) {
            localTriggerCommittedSeqByRoom.delete(key);
          }
        }
        audioEngine.clearCacheByPrefix(prefix);
        set((state) => {
          const nextAccounts = { ...state.accountStateByClient };
          delete nextAccounts[clientId];

          const nextLoadingAccount = { ...state.loadingAccountByClient };
          delete nextLoadingAccount[clientId];

          const nextRooms: Record<string, RoomSoundboardState> = {};
          for (const [key, value] of Object.entries(state.roomStateByKey)) {
            if (!key.startsWith(prefix)) nextRooms[key] = value;
          }

          const nextPickerCatalogs: Record<string, SoundboardPickerCatalog> = {};
          for (const [key, value] of Object.entries(state.pickerCatalogByKey)) {
            if (!key.startsWith(prefix)) nextPickerCatalogs[key] = value;
          }

          const nextLoadingRoom: Record<string, boolean> = {};
          for (const [key, value] of Object.entries(state.loadingRoomByKey)) {
            if (!key.startsWith(prefix)) nextLoadingRoom[key] = value;
          }

          const nextLoadingPickerCatalog: Record<string, boolean> = {};
          for (const [key, value] of Object.entries(state.loadingPickerCatalogByKey)) {
            if (!key.startsWith(prefix)) nextLoadingPickerCatalog[key] = value;
          }

          const remainingToasts: ActiveSoundboardToast[] = [];
          for (const toast of state.activeToasts) {
            if (toast.clientId === clientId) {
              clearToastTimer(toast.playId);
            } else {
              remainingToasts.push(toast);
            }
          }

          return {
            accountStateByClient: nextAccounts,
            roomStateByKey: nextRooms,
            pickerCatalogByKey: nextPickerCatalogs,
            loadingAccountByClient: nextLoadingAccount,
            loadingRoomByKey: nextLoadingRoom,
            loadingPickerCatalogByKey: nextLoadingPickerCatalog,
            activeToasts: remainingToasts,
          };
        });
      },

      reset: () => {
        resetGeneration += 1;
        clientGenerationById.clear();
        inFlightAccountLoads.clear();
        inFlightRoomLoads.clear();
        inFlightPickerCatalogLoads.clear();
        pickerCatalogRequestSeqByKey.clear();
        localTriggerNextSeqByRoom.clear();
        localTriggerCommittedSeqByRoom.clear();
        hasPendingLocalFallbackPlay = false;
        clearAllToastTimers();
        audioEngine.clearCache();
        set({
          accountStateByClient: {},
          roomStateByKey: {},
          pickerCatalogByKey: {},
          loadingAccountByClient: {},
          loadingRoomByKey: {},
          loadingPickerCatalogByKey: {},
          activeToasts: [],
        });
      },
    };
  });
}

let defaultActiveVoiceContextProvider: () => ActiveVoiceSoundboardContext | null =
  () => null;

export function setDefaultSoundboardVoiceContextProvider(
  provider: () => ActiveVoiceSoundboardContext | null,
): void {
  defaultActiveVoiceContextProvider = provider;
}

export const useSoundboardStore = createSoundboardStore({
  getActiveVoiceContext: () => defaultActiveVoiceContextProvider(),
});
