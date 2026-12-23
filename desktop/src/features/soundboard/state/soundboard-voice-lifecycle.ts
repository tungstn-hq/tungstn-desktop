import type {
  AccountSoundboardState,
  RoomSoundboardPolicy,
  RoomSoundboardState,
  SoundboardItem,
  SoundboardPack,
  VoipAudioDeviceInfo,
  VoipMediaSessionLifecycle,
} from "@/core/types";
import { useVoiceStore, type VoiceSession, type VoiceState } from "@/features/voice";
import {
  updateCachedNativeAudioOutputs,
  type NativeAudioOutputDevice,
} from "@/shared/audio-device-service";
import { registerActiveWorkspaceResetter } from "@/stores/active-workspace-reset-registry";
import { useClientStore } from "@/stores/client-store";
import {
  soundboardAudioEngine,
  type SoundboardAudioEngine,
} from "../audio/soundboard-audio-engine";
import {
  soundboardMasterVolumeToScalar,
  useSoundboardAudioPreferenceStore,
  type MutedSoundboardSendersByAccount,
  type SoundboardAudioPreferenceStore,
} from "./soundboard-audio-preferences";
import {
  setDefaultSoundboardVoiceContextProvider,
  soundboardRoomStateKey,
  useSoundboardStore,
  type ActiveVoiceSoundboardContext,
  type SoundboardStore,
} from "./soundboard-store";

export const ENTRANCE_SOUND_E2EE_DELAY_MS = 1_000;
export const ENTRANCE_SOUND_UNENCRYPTED_DELAY_MS = 300;
export const ENTRANCE_SOUND_MAX_PARTICIPANTS = 12;

export interface ResolvedEntranceSound {
  pack: SoundboardPack;
  item: SoundboardItem;
  displayName: string;
}

export interface EntranceSoundReadinessInput {
  lifecycle: VoipMediaSessionLifecycle | null | undefined;
  e2eeRequired: boolean;
  initialKeyShareCompleted: boolean;
  isDeafened: boolean;
  canPublishData: boolean;
  policyEnabled: boolean;
  participantCount: number;
}

export type EntranceSoundReadiness =
  | { status: "wait" }
  | { status: "ineligible" }
  | { status: "ready"; delayMs: number };

export function evaluateEntranceSoundReadiness(
  input: EntranceSoundReadinessInput,
): EntranceSoundReadiness {
  if (
    input.lifecycle === "reconnecting"
    || input.lifecycle === "closing"
    || input.lifecycle === "closed"
    || input.lifecycle === "failed"
  ) {
    return { status: "ineligible" };
  }
  if (input.lifecycle !== "joined") {
    return { status: "wait" };
  }
  if (input.e2eeRequired && !input.initialKeyShareCompleted) {
    return { status: "wait" };
  }
  if (
    input.isDeafened
    || !input.canPublishData
    || !input.policyEnabled
    || input.participantCount > ENTRANCE_SOUND_MAX_PARTICIPANTS
  ) {
    return { status: "ineligible" };
  }
  return {
    status: "ready",
    delayMs: input.e2eeRequired
      ? ENTRANCE_SOUND_E2EE_DELAY_MS
      : ENTRANCE_SOUND_UNENCRYPTED_DELAY_MS,
  };
}

export function resolveEntranceSoundForRoom(
  accountState: AccountSoundboardState | undefined,
  roomState: RoomSoundboardState | undefined,
  roomId: string,
  effectivePolicy: Pick<RoomSoundboardPolicy, "enabled" | "allow_external_sounds">,
): ResolvedEntranceSound | null {
  if (!effectivePolicy.enabled || !accountState) {
    return null;
  }
  const ref =
    accountState.preferences.room_entrances[roomId]
    ?? accountState.preferences.default_entrance
    ?? null;
  if (!ref) {
    return null;
  }

  const roomPacks = roomState?.packs ?? [];
  const spacePacks = roomState?.parent_space_packs ?? [];
  const localAllowedMxcs = new Set<string>();
  for (const pack of roomPacks) {
    for (const sound of pack.sounds) localAllowedMxcs.add(sound.url);
  }
  for (const pack of spacePacks) {
    for (const sound of pack.sounds) {
      if (!sound.has_encrypted_file) {
        localAllowedMxcs.add(sound.url);
      }
    }
  }

  const orderedPacks: readonly SoundboardPack[] = [
    ...roomPacks,
    ...spacePacks,
    ...accountState.personal_packs,
    ...accountState.subscribed_packs,
    ...(accountState.builtin_packs ?? []),
  ];

  for (const pack of orderedPacks) {
    if (pack.room_id !== ref.room_id || pack.pack_key !== ref.pack_key) {
      continue;
    }
    const item = pack.sounds.find(
      (candidate) => candidate.shortcode === ref.shortcode,
    );
    if (!item) {
      continue;
    }
    // Strict-E2EE clips are strictly room-only.
    if (item.has_encrypted_file && pack.room_id !== roomId) {
      return null;
    }
    const isRoomOrSpace =
      pack.scope === "room"
      || pack.scope === "parent_space"
      || localAllowedMxcs.has(item.url);
    if (!effectivePolicy.allow_external_sounds && !isRoomOrSpace) {
      return null;
    }
    return {
      pack,
      item,
      displayName: item.body?.trim() || item.shortcode,
    };
  }
  return null;
}

export interface SoundboardVoiceLifecycleDeps {
  voiceStore?: Pick<typeof useVoiceStore, "getState" | "subscribe">;
  soundboardStore?: Pick<SoundboardStore, "getState">;
  preferenceStore?: Pick<SoundboardAudioPreferenceStore, "getState" | "subscribe">;
  audioEngine?: Pick<
    SoundboardAudioEngine,
    "setMasterVolume" | "setMuted" | "stopSender" | "stopAll"
  >;
  updateNativeAudioOutputs?: (outputs: readonly NativeAudioOutputDevice[]) => void;
}

const INACTIVE_NATIVE_LIFECYCLES = new Set<string>([
  "closing",
  "closed",
  "failed",
]);

function isVoiceSessionActive(session: VoiceSession): boolean {
  const lifecycle = session.nativeMedia?.lifecycle;
  return !lifecycle || !INACTIVE_NATIVE_LIFECYCLES.has(lifecycle);
}

interface VoiceLifecycleSnapshot {
  isActive: boolean;
  sessionId: string | null;
  clientId: string | null;
  roomId: string | null;
  isDeafened: boolean;
  audioDevices: readonly VoipAudioDeviceInfo[] | null;
}

function extractVoiceLifecycleSnapshot(state: VoiceState): VoiceLifecycleSnapshot {
  if (state.joinState.status !== "success") {
    return {
      isActive: false,
      sessionId: null,
      clientId: null,
      roomId: null,
      isDeafened:
        state.joinState.status === "loading" ? state.joinState.isDeafened : false,
      audioDevices: null,
    };
  }
  const session = state.joinState.data;
  if (!isVoiceSessionActive(session)) {
    return {
      isActive: false,
      sessionId: null,
      clientId: null,
      roomId: null,
      isDeafened: session.isDeafened,
      audioDevices: session.nativeMedia?.audio_devices ?? null,
    };
  }
  return {
    isActive: true,
    sessionId: session.sessionId,
    clientId: session.clientId,
    roomId: session.roomId,
    isDeafened: session.isDeafened,
    audioDevices: session.nativeMedia?.audio_devices ?? null,
  };
}

export function getActiveVoiceSoundboardContext(
  voiceStore: Pick<typeof useVoiceStore, "getState"> = useVoiceStore,
): ActiveVoiceSoundboardContext | null {
  const voiceState = voiceStore.getState();
  if (voiceState.joinState.status !== "success") {
    return null;
  }
  const session = voiceState.joinState.data;
  if (!isVoiceSessionActive(session)) {
    return null;
  }
  const localParticipant = session.nativeMedia?.participants.find(
    (participant) => participant.local,
  );
  const localIdentity = localParticipant?.identity ?? null;
  const mappedUserId = localIdentity
    ? session.participantUserIds[localIdentity] ?? null
    : null;
  const localUserId =
    mappedUserId ?? useClientStore.getState().myProfile?.user_id ?? null;

  return {
    sessionId: session.sessionId,
    clientId: session.clientId,
    roomId: session.roomId,
    isDeafened: session.isDeafened,
    localUserId,
    localParticipantIdentity: localIdentity,
    canPublishData: session.nativeMedia?.can_publish_data ?? true,
    soundboardPolicy: session.nativeMedia?.soundboard_policy ?? null,
    initialKeyShareCompleted:
      session.nativeMedia?.initial_key_share_completed ?? !session.e2eeRequired,
    hasNonMsc4577Peers: session.nativeMedia?.has_non_msc4577_peers ?? false,
  };
}

setDefaultSoundboardVoiceContextProvider(() => getActiveVoiceSoundboardContext());

registerActiveWorkspaceResetter("soundboard", () => {
  soundboardAudioEngine.stopAll();
  soundboardAudioEngine.clearCache();
  useSoundboardStore.getState().reset();
});

function syncNativeOutputCache(
  audioDevices: readonly VoipAudioDeviceInfo[] | null,
  updateNativeAudioOutputs: (outputs: readonly NativeAudioOutputDevice[]) => void,
): void {
  if (!audioDevices || audioDevices.length === 0) return;
  const outputs = audioDevices
    .filter((device) => device.kind === "output")
    .map((device) => ({ id: device.id, name: device.name }));
  if (outputs.length > 0) {
    updateNativeAudioOutputs(outputs);
  }
}

function collectNewlyMutedSenders(
  previous: MutedSoundboardSendersByAccount,
  current: MutedSoundboardSendersByAccount,
): string[] {
  const newlyMuted: string[] = [];
  for (const [clientId, mutedUsers] of Object.entries(current)) {
    const prevForAccount = previous[clientId];
    for (const userId of Object.keys(mutedUsers)) {
      if (prevForAccount?.[userId] !== true) {
        newlyMuted.push(userId);
      }
    }
  }
  return newlyMuted;
}

const MAX_HANDLED_ENTRANCE_SESSIONS = 64;

interface PendingEntranceTimer {
  sessionId: string;
  clientId: string;
  roomId: string;
  timer: ReturnType<typeof setTimeout>;
  cancelled: boolean;
}

function recordHandledEntranceSession(
  handled: Set<string>,
  sessionId: string,
): void {
  if (handled.has(sessionId)) return;
  handled.add(sessionId);
  while (handled.size > MAX_HANDLED_ENTRANCE_SESSIONS) {
    const oldest = handled.values().next().value;
    if (oldest === undefined) break;
    handled.delete(oldest);
  }
}

function ensureEntranceStatesLoaded(
  soundboardStore: Pick<SoundboardStore, "getState">,
  clientId: string,
  roomId: string,
): Promise<void> {
  const snapshot = soundboardStore.getState();
  const roomKey = soundboardRoomStateKey(clientId, roomId);
  const tasks: Promise<unknown>[] = [];

  if (!snapshot.accountStateByClient[clientId]) {
    tasks.push(
      snapshot.loadAccountSoundboardState(clientId).catch(() => undefined),
    );
  }
  if (!snapshot.roomStateByKey[roomKey]) {
    tasks.push(
      snapshot.loadRoomSoundboardState(clientId, roomId).catch(() => undefined),
    );
  }
  if (tasks.length === 0) {
    return Promise.resolve();
  }
  return Promise.all(tasks).then(() => undefined);
}

export function startSoundboardVoiceLifecycle(
  deps: SoundboardVoiceLifecycleDeps = {},
): () => void {
  const voiceStore = deps.voiceStore ?? useVoiceStore;
  const soundboardStore = deps.soundboardStore ?? useSoundboardStore;
  const preferenceStore = deps.preferenceStore ?? useSoundboardAudioPreferenceStore;
  const audioEngine = deps.audioEngine ?? soundboardAudioEngine;
  const updateNativeAudioOutputs =
    deps.updateNativeAudioOutputs ?? updateCachedNativeAudioOutputs;

  const initialPrefs = preferenceStore.getState();
  audioEngine.setMasterVolume(
    soundboardMasterVolumeToScalar(initialPrefs.masterVolume),
  );
  audioEngine.setMuted(initialPrefs.isMuted);
  let previousMutedSenders = initialPrefs.mutedSendersByAccount;
  let prefetchedSessionId: string | null = null;
  let inFlightPrefetchSessionId: string | null = null;
  let disposed = false;

  const handledEntranceSessionIds = new Set<string>();
  let pendingEntrance: PendingEntranceTimer | null = null;

  const cancelPendingEntrance = (markHandled: boolean) => {
    const active = pendingEntrance;
    if (!active) return;
    pendingEntrance = null;
    active.cancelled = true;
    clearTimeout(active.timer);
    if (markHandled) {
      recordHandledEntranceSession(handledEntranceSessionIds, active.sessionId);
    }
  };

  const executeEntranceSound = async (
    entry: PendingEntranceTimer,
    stateLoadPromise: Promise<void>,
  ) => {
    try {
      if (disposed || entry.cancelled) {
        return;
      }

      // Keep `pendingEntrance` active across `await stateLoadPromise` so any
      // disconnect, reconnect, deafen, or >12 participant transition during load
      // permanently cancels this execution and marks the session handled.
      await stateLoadPromise;
      if (disposed || entry.cancelled) {
        return;
      }

      recordHandledEntranceSession(handledEntranceSessionIds, entry.sessionId);

      const liveState = voiceStore.getState();
      if (liveState.joinState.status !== "success") {
        return;
      }
      const session = liveState.joinState.data;
      const nativeMedia = session.nativeMedia;
      if (
        session.sessionId !== entry.sessionId
        || session.clientId !== entry.clientId
        || session.roomId !== entry.roomId
        || !nativeMedia
      ) {
        return;
      }

      const sbState = soundboardStore.getState();
      const roomState =
        sbState.roomStateByKey[
          soundboardRoomStateKey(session.clientId, session.roomId)
        ];
      const effectivePolicy = nativeMedia.soundboard_policy ?? roomState?.policy ?? {
        enabled: true,
        allow_external_sounds: true,
      };

      const finalReadiness = evaluateEntranceSoundReadiness({
        lifecycle: nativeMedia.lifecycle,
        e2eeRequired: session.e2eeRequired,
        initialKeyShareCompleted: nativeMedia.initial_key_share_completed === true,
        isDeafened: session.isDeafened || nativeMedia.audio.deafened,
        canPublishData: nativeMedia.can_publish_data === true,
        policyEnabled: effectivePolicy.enabled === true,
        participantCount: nativeMedia.participants.length,
      });
      if (finalReadiness.status !== "ready") {
        return;
      }

      const resolved = resolveEntranceSoundForRoom(
        sbState.accountStateByClient[session.clientId],
        roomState,
        session.roomId,
        effectivePolicy,
      );
      if (!resolved) {
        return;
      }

      if (pendingEntrance === entry) {
        pendingEntrance = null;
      }

      try {
        await sbState.triggerSound({
          clientId: session.clientId,
          roomId: session.roomId,
          mxc: resolved.item.url,
          shortcode: resolved.item.shortcode,
          body: resolved.displayName,
          emoji: resolved.item.emoji ?? null,
          emojiUrl: resolved.item.emoji_url ?? null,
          sha256: resolved.item.sha256 ?? null,
          volume: resolved.item.volume,
          durationMs: resolved.item.duration_ms ?? null,
        });
      } catch (error) {
        console.warn("[soundboard-voice-lifecycle] Entrance sound trigger failed", {
          sessionId: session.sessionId,
          roomId: session.roomId,
          error,
        });
      }
    } finally {
      if (pendingEntrance === entry) {
        pendingEntrance = null;
      }
    }
  };

  const evaluateEntranceForState = (voiceState: VoiceState) => {
    if (disposed) return;
    if (voiceState.joinState.status !== "success") {
      cancelPendingEntrance(true);
      return;
    }
    const session = voiceState.joinState.data;
    const nativeMedia = session.nativeMedia;
    const sessionId = session.sessionId;
    const lifecycle = nativeMedia?.lifecycle ?? null;

    if (
      pendingEntrance
      && (pendingEntrance.sessionId !== sessionId
        || pendingEntrance.roomId !== session.roomId)
    ) {
      cancelPendingEntrance(true);
    }

    if (handledEntranceSessionIds.has(sessionId)) {
      if (pendingEntrance?.sessionId === sessionId) {
        cancelPendingEntrance(true);
      }
      return;
    }

    // Never fire on Reconnecting -> Joined or terminal lifecycles.
    if (
      lifecycle === "reconnecting"
      || lifecycle === "closing"
      || lifecycle === "closed"
      || lifecycle === "failed"
    ) {
      if (pendingEntrance?.sessionId === sessionId) {
        cancelPendingEntrance(true);
      } else {
        recordHandledEntranceSession(handledEntranceSessionIds, sessionId);
      }
      return;
    }

    const isDeafened = session.isDeafened || nativeMedia?.audio.deafened === true;
    if (pendingEntrance?.sessionId === sessionId) {
      const stillEligible =
        !isDeafened
        && lifecycle === "joined"
        && nativeMedia?.can_publish_data === true
        && nativeMedia?.soundboard_policy?.enabled !== false
        && nativeMedia.participants.length <= ENTRANCE_SOUND_MAX_PARTICIPANTS;
      if (!stillEligible) {
        cancelPendingEntrance(true);
      }
      return;
    }

    if (!nativeMedia) {
      return;
    }

    const readiness = evaluateEntranceSoundReadiness({
      lifecycle,
      e2eeRequired: session.e2eeRequired,
      initialKeyShareCompleted: nativeMedia.initial_key_share_completed === true,
      isDeafened,
      canPublishData: nativeMedia.can_publish_data === true,
      policyEnabled: nativeMedia.soundboard_policy?.enabled !== false,
      participantCount: nativeMedia.participants.length,
    });

    if (readiness.status === "ineligible") {
      recordHandledEntranceSession(handledEntranceSessionIds, sessionId);
      return;
    }
    if (readiness.status === "wait") {
      // Warm pack & preference state while awaiting initial E2EE key share so firing is instant.
      if (lifecycle === "joined" && !isDeafened) {
        void ensureEntranceStatesLoaded(
          soundboardStore,
          session.clientId,
          session.roomId,
        );
      }
      return;
    }

    const stateLoadPromise = ensureEntranceStatesLoaded(
      soundboardStore,
      session.clientId,
      session.roomId,
    );
    const entry: PendingEntranceTimer = {
      sessionId,
      clientId: session.clientId,
      roomId: session.roomId,
      cancelled: false,
      timer: setTimeout(() => {
        void executeEntranceSound(entry, stateLoadPromise);
      }, readiness.delayMs),
    };
    pendingEntrance = entry;
  };

  const maybePrefetch = (voice: VoiceLifecycleSnapshot) => {
    if (
      !voice.isActive
      || !voice.sessionId
      || !voice.clientId
      || !voice.roomId
      || voice.isDeafened
    ) {
      return;
    }
    const prefs = preferenceStore.getState();
    if (prefs.isMuted || prefs.masterVolume <= 0) {
      return;
    }
    if (
      prefetchedSessionId === voice.sessionId
      || inFlightPrefetchSessionId === voice.sessionId
    ) {
      return;
    }
    const targetSessionId = voice.sessionId;
    inFlightPrefetchSessionId = targetSessionId;
    void soundboardStore
      .getState()
      .prefetchForVoiceRoom(voice.clientId, voice.roomId)
      .then(() => {
        const liveVoice = extractVoiceLifecycleSnapshot(voiceStore.getState());
        const livePrefs = preferenceStore.getState();
        if (
          liveVoice.isActive
          && liveVoice.sessionId === targetSessionId
          && !liveVoice.isDeafened
          && !livePrefs.isMuted
          && livePrefs.masterVolume > 0
        ) {
          prefetchedSessionId = targetSessionId;
        }
      })
      .finally(() => {
        if (inFlightPrefetchSessionId === targetSessionId) {
          inFlightPrefetchSessionId = null;
        }
      });
  };

  const initialVoiceState = voiceStore.getState();
  let previousVoice = extractVoiceLifecycleSnapshot(initialVoiceState);
  syncNativeOutputCache(previousVoice.audioDevices, updateNativeAudioOutputs);
  maybePrefetch(previousVoice);
  evaluateEntranceForState(initialVoiceState);

  const unsubscribePrefs = preferenceStore.subscribe((nextPrefs) => {
    audioEngine.setMasterVolume(
      soundboardMasterVolumeToScalar(nextPrefs.masterVolume),
    );
    audioEngine.setMuted(nextPrefs.isMuted);
    if (nextPrefs.mutedSendersByAccount !== previousMutedSenders) {
      const newlyMuted = collectNewlyMutedSenders(
        previousMutedSenders,
        nextPrefs.mutedSendersByAccount,
      );
      previousMutedSenders = nextPrefs.mutedSendersByAccount;
      for (const userId of newlyMuted) {
        audioEngine.stopSender(userId);
      }
    }
    maybePrefetch(extractVoiceLifecycleSnapshot(voiceStore.getState()));
  });

  const unsubscribeVoice = voiceStore.subscribe((nextVoiceState) => {
    const nextVoice = extractVoiceLifecycleSnapshot(nextVoiceState);

    if (
      nextVoice.audioDevices
      && nextVoice.audioDevices !== previousVoice.audioDevices
    ) {
      syncNativeOutputCache(nextVoice.audioDevices, updateNativeAudioOutputs);
    }

    const leftOrSwitchedSession =
      previousVoice.sessionId !== null
      && (
        !nextVoice.isActive
        || nextVoice.sessionId !== previousVoice.sessionId
        || nextVoice.roomId !== previousVoice.roomId
      );
    const becameDeafened = !previousVoice.isDeafened && nextVoice.isDeafened;

    if (leftOrSwitchedSession) {
      prefetchedSessionId = null;
    }

    if (leftOrSwitchedSession || becameDeafened) {
      audioEngine.stopAll();
      soundboardStore.getState().clearToasts();
    }

    evaluateEntranceForState(nextVoiceState);
    maybePrefetch(nextVoice);
    previousVoice = nextVoice;
  });

  return () => {
    disposed = true;
    cancelPendingEntrance(false);
    unsubscribePrefs();
    unsubscribeVoice();
  };
}
