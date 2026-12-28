/**
 * Voice store: active room voice session state and actions.
 *
 * Rust owns MatrixRTC, LiveKit room state, E2EE keys, and local audio. The
 * renderer receives non-secret snapshots and sends typed control commands.
 * Remaining LiveKit-shaped controllers are presentation-only transition seams.
 */

import { create } from "zustand";
import { ActiveLiveKitSession } from "../session/active-livekit-session";
import {
  clearOutgoingRing,
  clearOutgoingRingForDecline,
  type OutgoingCallPublisher,
} from "../calls/call-ringing";
import { isDirectTwoMemberRoom } from "../calls/call-lifecycle";
import { playCommonSoundEvent } from "@/features/notifications";
import { subscribePreferenceCommits } from "@/core/preferences/preference-commits";
import type { ParticipantUserIdMap } from "@/shared/matrix-participant-identity";
import {
  collectNewUnresolvedRemoteIdentities,
  collectRemoteParticipantIdentityKeys,
  isResolvedRemoteIdentity,
  isResolvedRemoteIdentityNewAgainstKeys,
  isWithinRemoteJoinGraceWindow,
  shouldPlayRemoteParticipantJoinCue,
} from "./voice-participant-join-cue";
import { preferenceKeys } from "@/core/preferences/preference-keys";
import * as roomBridge from "@/core/bridge/rooms";
import * as voipBridge from "@/core/bridge/voip";
import type { VoipMediaSessionSnapshot } from "@/core/types";
import { registerActiveWorkspaceResetter } from "@/stores/active-workspace-reset-registry";
import {
  constrainCodecDetectionForPublication,
  detectPreferredVoiceVideoCodec,
  type CodecDetectionResult,
} from "../codecs/codec-capabilities";
import { constrainCodecDetectionForPublishPlatform } from "../codecs/codec-publish-platform-policy";
import { VoiceCodecPreferenceController } from "../codecs/codec-preference-controller";
import { VoiceConnectionStatsActions } from "../session/connection-stats-actions";
import { createVoiceConnectionStatsCollector } from "../session/connection-stats-collector";
import { subscribeNativeVoiceAudioDevicePreferenceChanges } from "../media/devices";
import { VoiceParticipantMediaRecovery } from "../e2ee/e2ee";
import { getEnabledPublishVideoCodecs } from "../e2ee/e2ee-codecs";
import { readVoiceMediaPreferences, voiceMediaPreferenceKeys } from "../media/media-preferences";
import { VoiceLocalMicrophoneController } from "../media/local-microphone";
import { VoiceLocalMicrophoneActions } from "../media/local-microphone-actions";
import { VoiceLocalMediaController } from "../media/local-media";
import { VoiceLocalMediaActions } from "../media/local-media-actions";
import type { VoiceMediaPreferences } from "../media/publish-options";
import { canUseNativeScreenShare, createNativeScreenShareConfig } from "../media/native-screen-share";
import { releaseRemoteAudioElements } from "../media/remote-audio-playback";
import { VoiceRemoteVideoWatchActions } from "../media/remote-video-watch-actions";
import { VoiceSessionJoinActions } from "../session/session-join-actions";
import { VoiceSessionLifecycleActions } from "../session/session-lifecycle-actions";
import {
  applyNativeMediaSnapshot,
  applyNativeParticipantMemberships,
} from "../session/session";
import type { PendingVoiceFocusConsent, VoiceState } from "../model/voice-types";
import {
  pickDefaultActivePipStreamKey,
  voiceVideoStreamKey,
} from "../model/watched-streams";
import { useNativeMediaRuntimeStore } from "./native-media-runtime-store";
import { useRemoteParticipantAudioPreferenceStore } from "./remote-participant-audio-preferences";
import { useTrustedVoiceFocusStore } from "./trusted-voice-focus-store";
export type {
  OutgoingCallRing,
  ScreenShareAudioMode,
  ScreenShareOptions,
  VoiceAudioTrack,
  VoiceSession,
  VoiceVideoPublication,
  VoiceVideoTrack,
} from "../model/voice-types";

const _participantMediaRecovery = new VoiceParticipantMediaRecovery();
const _localMicrophone = new VoiceLocalMicrophoneController();
const _localMedia = new VoiceLocalMediaController();
const _codecPreferences = new VoiceCodecPreferenceController();
const _activeLiveKitSession = new ActiveLiveKitSession({
  localMicrophone: _localMicrophone,
  mediaRecovery: _participantMediaRecovery,
  releaseRemoteAudioElements,
  isDeafened: () => {
    const state = useVoiceStore.getState().joinState;
    return state.status === "success" && state.data.isDeafened;
  },
});
let _connectionStatsActions: VoiceConnectionStatsActions;
let _localMicrophoneActions: VoiceLocalMicrophoneActions;
let _localMediaActions: VoiceLocalMediaActions;
let _remoteVideoWatchActions: VoiceRemoteVideoWatchActions;
let _sessionJoinActions: VoiceSessionJoinActions;
let _sessionLifecycleActions: VoiceSessionLifecycleActions;
const _bufferedMediaSnapshotsBySessionId = new Map<string, VoipMediaSessionSnapshot>();
const _declinedSubscriberFocusOriginsBySession = new Map<string, Set<string>>();
const _recentlyUnwatchedStreamKeysBySessionId = new Map<string, Set<string>>();
const _remoteMuteSyncByKey = new Map<string, { latestMuted: boolean }>();
interface PendingUnresolvedJoinEntry {
  previousKeys: Set<string>;
  wasOutgoingRinging: boolean;
  joinedAtMs?: number;
  snapshotAtMs: number;
}
const _pendingUnresolvedJoinCueBySessionId = new Map<
  string,
  Map<string, PendingUnresolvedJoinEntry>
>();
let _subscriberConsentQueue: PendingVoiceFocusConsent[] = [];

function clearSubscriberFocusConsentState(sessionId?: string): void {
  if (sessionId) {
    _bufferedMediaSnapshotsBySessionId.delete(sessionId);
    _declinedSubscriberFocusOriginsBySession.delete(sessionId);
    _recentlyUnwatchedStreamKeysBySessionId.delete(sessionId);
    _pendingUnresolvedJoinCueBySessionId.delete(sessionId);
    _subscriberConsentQueue = _subscriberConsentQueue.filter(
      (entry) => entry.sessionId !== sessionId,
    );
    const pending = useVoiceStore.getState().pendingFocusConsent;
    if (pending?.kind === "subscriber" && pending.sessionId === sessionId) {
      useVoiceStore.setState({ pendingFocusConsent: null });
    }
    return;
  }
  _bufferedMediaSnapshotsBySessionId.clear();
  _declinedSubscriberFocusOriginsBySession.clear();
  _recentlyUnwatchedStreamKeysBySessionId.clear();
  _pendingUnresolvedJoinCueBySessionId.clear();
  _subscriberConsentQueue = [];
  if (useVoiceStore.getState().pendingFocusConsent?.kind === "subscriber") {
    useVoiceStore.setState({ pendingFocusConsent: null });
  }
}

export function __resetVoiceStoreRuntimeStateForTests(): void {
  clearSubscriberFocusConsentState();
  _remoteMuteSyncByKey.clear();
  useVoiceStore.setState({ isLocalPreviewPaused: false });
}

function advanceSubscriberConsentQueue(activeSessionId: string | null): void {
  _subscriberConsentQueue = _subscriberConsentQueue.filter(
    (entry) => activeSessionId !== null && entry.sessionId === activeSessionId,
  );
  const next = _subscriberConsentQueue.shift() ?? null;
  useVoiceStore.setState({ pendingFocusConsent: next });
}

function hasUnresolvedRemoteParticipantIdentity(
  participants: readonly string[],
  participantUserIds: Readonly<Record<string, string>>,
): boolean {
  return participants.some(
    (identity) =>
      !(identity.startsWith("@") && identity.includes(":"))
      && !Object.hasOwn(participantUserIds, identity),
  );
}

subscribeNativeVoiceAudioDevicePreferenceChanges(() =>
  _activeLiveKitSession.getActiveSessionId(),
);

function syncRemoteAudioMutedToNative(
  scope: "voice" | "capture",
  sessionId: string,
  userId: string,
  muted: boolean,
): void {
  const sendMute = scope === "capture"
    ? voipBridge.setRoomVoiceRemoteCaptureAudioMuted
    : voipBridge.setRoomVoiceRemoteParticipantMuted;
  if (typeof sendMute !== "function") {
    return;
  }
  const key = `${scope}\0${sessionId}\0${userId}`;
  const existing = _remoteMuteSyncByKey.get(key);
  if (existing) {
    existing.latestMuted = muted;
    return;
  }
  const entry = { latestMuted: muted };
  _remoteMuteSyncByKey.set(key, entry);
  void (async () => {
    try {
      while (true) {
        const targetMuted = entry.latestMuted;
        const currentJoinState = useVoiceStore.getState().joinState;
        if (
          currentJoinState.status !== "success"
          || !currentJoinState.data.nativeMedia
          || currentJoinState.data.sessionId !== sessionId
        ) {
          return;
        }
        try {
          await sendMute(sessionId, userId, targetMuted);
        } catch (error) {
          console.warn("Failed to sync native remote participant mute state", {
            scope,
            sessionId,
            userId,
            muted: targetMuted,
            error,
          });
        }
        if (entry.latestMuted === targetMuted) {
          return;
        }
      }
    } finally {
      if (_remoteMuteSyncByKey.get(key) === entry) {
        _remoteMuteSyncByKey.delete(key);
      }
    }
  })();
}

useRemoteParticipantAudioPreferenceStore.subscribe((nextState, prevState) => {
  const joinState = useVoiceStore.getState().joinState;
  if (joinState.status !== "success" || !joinState.data.nativeMedia) return;
  const { clientId, sessionId } = joinState.data;
  const prevByUser = prevState.preferencesByAccount[clientId] ?? {};
  const nextByUser = nextState.preferencesByAccount[clientId] ?? {};
  const userIds = new Set([
    ...Object.keys(prevByUser),
    ...Object.keys(nextByUser),
  ]);
  for (const userId of userIds) {
    const prevMuted = prevByUser[userId]?.muted === true;
    const nextMuted = nextByUser[userId]?.muted === true;
    if (prevMuted === nextMuted) continue;
    syncRemoteAudioMutedToNative("voice", sessionId, userId, nextMuted);
  }

  const prevCaptureByUser = prevState.capturePreferencesByAccount[clientId] ?? {};
  const nextCaptureByUser = nextState.capturePreferencesByAccount[clientId] ?? {};
  const captureUserIds = new Set([
    ...Object.keys(prevCaptureByUser),
    ...Object.keys(nextCaptureByUser),
  ]);
  for (const userId of captureUserIds) {
    const prevMuted = prevCaptureByUser[userId]?.muted === true;
    const nextMuted = nextCaptureByUser[userId]?.muted === true;
    if (prevMuted === nextMuted) continue;
    syncRemoteAudioMutedToNative("capture", sessionId, userId, nextMuted);
  }
});

const publishOutgoingCall: OutgoingCallPublisher = (outgoingCall) => {
  useVoiceStore.setState({ outgoingCall });
};

function remoteParticipantCount(
  snapshot: VoipMediaSessionSnapshot,
): number {
  return snapshot.participants.filter((participant) => !participant.local).length;
}

interface NativeParticipantTransitionContext {
  previous: VoipMediaSessionSnapshot;
  next: VoipMediaSessionSnapshot;
  previousUserIds: ParticipantUserIdMap;
  nextUserIds: ParticipantUserIdMap;
  clientId: string;
  roomId: string;
  isBufferedReplay: boolean;
  sessionIsDeafened: boolean;
  joinedAtMs?: number;
}

function applyNativeParticipantTransitions(
  context: NativeParticipantTransitionContext,
): void {
  const {
    previous,
    next,
    previousUserIds,
    nextUserIds,
    clientId,
    roomId,
    isBufferedReplay,
    sessionIsDeafened,
    joinedAtMs,
  } = context;
  const previousRemoteCount = remoteParticipantCount(previous);
  const nextRemoteCount = remoteParticipantCount(next);
  const wasOutgoingRinging = useVoiceStore.getState().outgoingCall !== null;

  if (previousRemoteCount === 0 && nextRemoteCount > 0) {
    // Stop outgoing dial tone synchronously before playing any monophonic join chime.
    clearOutgoingRing(publishOutgoingCall);
  }

  const isReconnectTransition =
    next.lifecycle === "reconnecting"
    || (previous.lifecycle === "reconnecting" && next.lifecycle === "joined");
  const isDeafenedTransition = next.audio.deafened || sessionIsDeafened;

  if (
    isBufferedReplay
    || previous.session_id !== next.session_id
    || isReconnectTransition
    || isDeafenedTransition
  ) {
    _pendingUnresolvedJoinCueBySessionId.delete(next.session_id);
  } else {
    const existingPending = _pendingUnresolvedJoinCueBySessionId.get(next.session_id);
    if (existingPending) {
      const currentRemoteRaw = new Set(
        next.participants
          .filter((participant) => !participant.local)
          .map((participant) => participant.identity),
      );
      for (const rawId of [...existingPending.keys()]) {
        if (!currentRemoteRaw.has(rawId)) {
          existingPending.delete(rawId);
        }
      }
      if (existingPending.size === 0) {
        _pendingUnresolvedJoinCueBySessionId.delete(next.session_id);
      }
    }
  }

  if (
    shouldPlayRemoteParticipantJoinCue({
      previous,
      next,
      previousUserIds,
      nextUserIds,
      isBufferedReplay,
      wasOutgoingRinging,
      sessionIsDeafened,
      joinedAtMs,
    })
  ) {
    void playCommonSoundEvent("voice-chat-join");
  } else if (
    !isBufferedReplay
    && previous.session_id === next.session_id
    && !isReconnectTransition
    && !isDeafenedTransition
    && !isWithinRemoteJoinGraceWindow(joinedAtMs, wasOutgoingRinging)
  ) {
    const newlyUnresolved = collectNewUnresolvedRemoteIdentities(
      previous,
      next,
      previousUserIds,
      nextUserIds,
    );
    if (newlyUnresolved.length > 0) {
      const previousKeys = collectRemoteParticipantIdentityKeys(
        previous,
        previousUserIds,
        nextUserIds,
      );
      let pendingByIdentity = _pendingUnresolvedJoinCueBySessionId.get(next.session_id);
      if (!pendingByIdentity) {
        pendingByIdentity = new Map<string, PendingUnresolvedJoinEntry>();
        _pendingUnresolvedJoinCueBySessionId.set(next.session_id, pendingByIdentity);
      }
      const snapshotAtMs = Date.now();
      for (const rawId of newlyUnresolved) {
        const existing = pendingByIdentity.get(rawId);
        if (!existing) {
          pendingByIdentity.set(rawId, {
            previousKeys,
            wasOutgoingRinging,
            joinedAtMs,
            snapshotAtMs,
          });
        } else if (wasOutgoingRinging) {
          existing.wasOutgoingRinging = true;
        }
      }
    }
  }

  if (previousRemoteCount === 0 || nextRemoteCount > 0) return;

  void isDirectTwoMemberRoom(clientId, roomId).then((isDirect) => {
    const state = useVoiceStore.getState().joinState;
    if (!isDirect || state.status !== "success") return;
    if (state.data.sessionId !== next.session_id) return;
    if (!state.data.nativeMedia) return;
    if (remoteParticipantCount(state.data.nativeMedia) > 0) return;
    void useVoiceStore.getState().leaveCall();
  });
}

let _replayingBufferedMediaSnapshot = false;

async function readActiveVoiceMediaPreferences(
  clientId: string,
): Promise<VoiceMediaPreferences> {
  const enabledPublishCodecs = getEnabledPublishVideoCodecs(
    _activeLiveKitSession.getRoom(),
  );
  const preferences = await readVoiceMediaPreferences(clientId, {
    enabledPublishCodecs: enabledPublishCodecs
      ? new Set(enabledPublishCodecs)
      : null,
  });
  _codecPreferences.setPlan(preferences.codecPlan);
  return preferences;
}

export async function detectAvailableVoiceVideoCodecs(): Promise<CodecDetectionResult> {
  const detection = await detectPreferredVoiceVideoCodec();
  const enabledPublishCodecs = getEnabledPublishVideoCodecs(
    _activeLiveKitSession.getRoom(),
  );
  return constrainCodecDetectionForPublishPlatform(
    constrainCodecDetectionForPublication(detection, enabledPublishCodecs),
  );
}

interface LocalPreviewPauseState {
  isLocalPreviewPaused: boolean;
  setLocalPreviewPaused: (paused: boolean) => void;
}

export const useVoiceStore = create<VoiceState & LocalPreviewPauseState>((_set, get) => ({
  joinState: { status: "uninitialized" },
  pendingFocusConsent: null,
  voiceConnectionStats: null,
  outgoingCall: null,
  isLocalPreviewPaused: false,
  setLocalPreviewPaused: (paused) => {
    if (get().isLocalPreviewPaused === paused) return;
    useVoiceStore.setState({ isLocalPreviewPaused: paused });
  },
  refreshVoiceConnectionStats: () => _connectionStatsActions.refreshVoiceConnectionStats(),

  joinRoom: async (clientId, roomId, options) => {
    useVoiceStore.setState({ voiceConnectionStats: null, isLocalPreviewPaused: false });
    await _sessionJoinActions.joinRoom(clientId, roomId, options);
    const state = get().joinState;
    if (
      state.status !== "success"
      || state.data.clientId !== clientId
      || state.data.roomId !== roomId
      || !state.data.nativeMedia
    ) {
      return;
    }
    const buffered = _bufferedMediaSnapshotsBySessionId.get(state.data.sessionId);
    if (buffered) {
      _bufferedMediaSnapshotsBySessionId.delete(state.data.sessionId);
      _replayingBufferedMediaSnapshot = true;
      try {
        get().applyMediaSnapshot(buffered);
      } finally {
        _replayingBufferedMediaSnapshot = false;
      }
    }
    get().applyRoomVoiceParticipantsChanged(clientId, roomId);
    const latestState = get().joinState;
    const snapshot =
      latestState.status === "success" && latestState.data.nativeMedia
        ? latestState.data.nativeMedia
        : state.data.nativeMedia;
    useNativeMediaRuntimeStore.getState().activateSession({
      session_id: snapshot.session_id,
      generation: snapshot.generation,
      revision: snapshot.revision,
      runtime: snapshot.screen_share,
      active_speakers: snapshot.participants
        .filter((participant) => participant.speaking)
        .map((participant) => participant.identity),
    });
  },

  approveExternalFocus: (trustPermanently) => {
    const pending = get().pendingFocusConsent;
    if (pending?.kind === "subscriber" && pending.sessionId) {
      const state = get().joinState;
      const activeSessionId =
        state.status === "success" ? state.data.sessionId : null;
      if (trustPermanently) {
        useTrustedVoiceFocusStore
          .getState()
          .trustOrigin(pending.clientId, pending.focusOrigin);
      }
      advanceSubscriberConsentQueue(activeSessionId);
      if (
        activeSessionId === pending.sessionId
        && typeof voipBridge.approveRoomVoiceSubscriberFocus === "function"
      ) {
        void voipBridge
          .approveRoomVoiceSubscriberFocus(pending.sessionId, pending.focusOrigin)
          .catch(() => undefined);
      }
      return;
    }
    _sessionJoinActions.approveExternalFocus(trustPermanently);
  },

  cancelExternalFocusConsent: () => {
    const pending = get().pendingFocusConsent;
    if (pending?.kind === "subscriber" && pending.sessionId) {
      let declined = _declinedSubscriberFocusOriginsBySession.get(pending.sessionId);
      if (!declined) {
        declined = new Set();
        _declinedSubscriberFocusOriginsBySession.set(pending.sessionId, declined);
      }
      declined.add(pending.focusOrigin);
      const state = get().joinState;
      const activeSessionId =
        state.status === "success" ? state.data.sessionId : null;
      advanceSubscriberConsentQueue(activeSessionId);
      return;
    }
    _sessionJoinActions.cancelExternalFocusConsent();
  },

  cancelJoin: async () => {
    clearSubscriberFocusConsentState();
    useVoiceStore.setState({ voiceConnectionStats: null, isLocalPreviewPaused: false });
    await _sessionJoinActions.cancelJoin();
  },

  leaveCall: async () => {
    const state = get().joinState;
    const sessionId = state.status === "success" ? state.data.sessionId : null;
    clearSubscriberFocusConsentState(sessionId ?? undefined);
    _sessionJoinActions.cancelExternalFocusConsent();
    useVoiceStore.setState({ voiceConnectionStats: null, isLocalPreviewPaused: false });
    if (state.status === "loading") {
      await _sessionJoinActions.cancelJoin();
      return;
    }
    if (state.status === "success") {
      _sessionJoinActions.abandonSessionSetup(state.data.sessionId);
    }
    await _sessionLifecycleActions.leaveCall();
    if (sessionId) {
      useNativeMediaRuntimeStore.getState().clearSession(sessionId);
    }
  },

  setMuted: (muted) => _localMicrophoneActions.setMuted(muted),

  setDeafened: (deafened) => _localMicrophoneActions.setDeafened(deafened),

  setCameraSharing: (enabled) => _localMediaActions.setCameraSharing(enabled),

  setScreenSharing: (enabled, options) =>
    _localMediaActions.setScreenSharing(enabled, options),

  watchRemoteVideoTrack: async (participantIdentity, trackSid) => {
    const state = get().joinState;
    const optimisticSessionId =
      state.status === "success" ? state.data.sessionId : null;
    const optimisticKey =
      state.status === "success"
        ? voiceVideoStreamKey(state.data.roomId, {
          participantIdentity,
          trackSid,
        })
        : null;
    const hadKeyBefore =
      state.status === "success" && optimisticKey
        ? (state.data.watchedVideoStreamKeys ?? []).includes(optimisticKey)
        : false;
    if (state.status === "success" && optimisticKey) {
      _recentlyUnwatchedStreamKeysBySessionId
        .get(state.data.sessionId)
        ?.delete(optimisticKey);
      const existingKeys = state.data.watchedVideoStreamKeys ?? [];
      const nextWatchedKeys = [
        ...existingKeys.filter((entry) => entry !== optimisticKey),
        optimisticKey,
      ];
      useVoiceStore.setState({
        joinState: {
          ...state,
          data: {
            ...state.data,
            watchedVideoStreamKeys: nextWatchedKeys,
            activePipStreamKey: optimisticKey,
          },
        },
      });
    }
    try {
      await _remoteVideoWatchActions.watchRemoteVideoTrack(
        participantIdentity,
        trackSid,
      );
    } catch (error) {
      const current = get().joinState;
      if (
        !hadKeyBefore
        && optimisticSessionId
        && optimisticKey
        && current.status === "success"
        && current.data.sessionId === optimisticSessionId
      ) {
        const rolledBackKeys = (current.data.watchedVideoStreamKeys ?? []).filter(
          (entry) => entry !== optimisticKey,
        );
        const nextActivePip =
          (current.data.activePipStreamKey ?? null) === optimisticKey
            ? pickDefaultActivePipStreamKey(
              current.data.roomId,
              rolledBackKeys,
              current.data.videoPublications,
            )
            : (current.data.activePipStreamKey ?? null);
        useVoiceStore.setState({
          joinState: {
            ...current,
            data: {
              ...current.data,
              watchedVideoStreamKeys: rolledBackKeys,
              activePipStreamKey: nextActivePip,
            },
          },
        });
      }
      throw error;
    }
  },

  stopWatchingRemoteVideoTrack: async (participantIdentity, trackSid) => {
    const state = get().joinState;
    const optimisticSessionId =
      state.status === "success" ? state.data.sessionId : null;
    const optimisticKey =
      state.status === "success"
        ? voiceVideoStreamKey(state.data.roomId, {
          participantIdentity,
          trackSid,
        })
        : null;
    const hadKeyBefore =
      state.status === "success" && optimisticKey
        ? (state.data.watchedVideoStreamKeys ?? []).includes(optimisticKey)
        : false;
    const wasActivePipBefore =
      state.status === "success" && optimisticKey
        ? (state.data.activePipStreamKey ?? null) === optimisticKey
        : false;
    if (state.status === "success" && optimisticKey) {
      let suppressed = _recentlyUnwatchedStreamKeysBySessionId.get(
        state.data.sessionId,
      );
      if (!suppressed) {
        suppressed = new Set<string>();
        _recentlyUnwatchedStreamKeysBySessionId.set(
          state.data.sessionId,
          suppressed,
        );
      }
      suppressed.add(optimisticKey);
      const existingKeys = state.data.watchedVideoStreamKeys ?? [];
      const nextWatchedKeys = existingKeys.filter(
        (entry) => entry !== optimisticKey,
      );
      const currentActivePip = state.data.activePipStreamKey ?? null;
      const nextActivePip =
        currentActivePip === optimisticKey
          ? pickDefaultActivePipStreamKey(
            state.data.roomId,
            nextWatchedKeys,
            state.data.videoPublications,
          )
          : currentActivePip;
      useVoiceStore.setState({
        joinState: {
          ...state,
          data: {
            ...state.data,
            watchedVideoStreamKeys: nextWatchedKeys,
            activePipStreamKey: nextActivePip,
          },
        },
      });
    }
    try {
      await _remoteVideoWatchActions.stopWatchingRemoteVideoTrack(
        participantIdentity,
        trackSid,
      );
    } catch (error) {
      if (optimisticSessionId && optimisticKey) {
        const suppressed =
          _recentlyUnwatchedStreamKeysBySessionId.get(optimisticSessionId);
        if (suppressed) {
          suppressed.delete(optimisticKey);
          if (suppressed.size === 0) {
            _recentlyUnwatchedStreamKeysBySessionId.delete(optimisticSessionId);
          }
        }
      }
      const current = get().joinState;
      if (
        hadKeyBefore
        && optimisticSessionId
        && optimisticKey
        && current.status === "success"
        && current.data.sessionId === optimisticSessionId
      ) {
        const publicationStillActive = current.data.videoPublications.some(
          (publication) =>
            voiceVideoStreamKey(current.data.roomId, publication)
            === optimisticKey,
        );
        if (publicationStillActive) {
          const existingKeys = current.data.watchedVideoStreamKeys ?? [];
          const restoredKeys = existingKeys.includes(optimisticKey)
            ? existingKeys
            : [...existingKeys, optimisticKey];
          const restoredActivePip = wasActivePipBefore
            ? optimisticKey
            : (current.data.activePipStreamKey
              ?? pickDefaultActivePipStreamKey(
                current.data.roomId,
                restoredKeys,
                current.data.videoPublications,
              ));
          useVoiceStore.setState({
            joinState: {
              ...current,
              data: {
                ...current.data,
                watchedVideoStreamKeys: restoredKeys,
                activePipStreamKey: restoredActivePip,
              },
            },
          });
        }
      }
      throw error;
    }
  },

  setFocusedUserId: (userId) => {
    const state = get().joinState;
    if (state.status !== "success") return;
    if ((state.data.focusedUserId ?? null) === userId) return;
    useVoiceStore.setState({
      joinState: {
        ...state,
        data: {
          ...state.data,
          focusedUserId: userId,
        },
      },
    });
  },

  setActivePipStreamKey: (streamKey) => {
    const state = get().joinState;
    if (state.status !== "success") return;
    if ((state.data.activePipStreamKey ?? null) === streamKey) return;
    useVoiceStore.setState({
      joinState: {
        ...state,
        data: {
          ...state.data,
          activePipStreamKey: streamKey,
        },
      },
    });
  },

  setPushToTalkConfigured: (configured) =>
    _localMicrophoneActions.setPushToTalkConfigured(configured),

  setPushToTalkActive: (active) =>
    _localMicrophoneActions.setPushToTalkActive(active),

  applySessionEnded: (sessionId) => {
    clearSubscriberFocusConsentState(sessionId);
    _sessionJoinActions.abandonSessionSetup(sessionId);
    const state = get().joinState;
    const resetPreviewPause =
      state.status === "success" && state.data.sessionId === sessionId;
    const resetConnectionStats =
      get().voiceConnectionStats?.sessionId === sessionId;
    if (resetConnectionStats || resetPreviewPause) {
      useVoiceStore.setState({
        ...(resetConnectionStats ? { voiceConnectionStats: null } : {}),
        ...(resetPreviewPause ? { isLocalPreviewPaused: false } : {}),
      });
    }
    _sessionLifecycleActions.applySessionEnded(sessionId);
  },

  applyRtcCallDeclined: (notificationEventId) => {
    clearOutgoingRingForDecline(notificationEventId, publishOutgoingCall);
  },

  applyE2eeStatus: async (status) => {
    const state = get().joinState;
    if (state.status !== "success" || state.data.sessionId !== status.session_id)
      return;
    useVoiceStore.setState({
      joinState: {
        ...state,
        data: {
          ...state.data,
          e2eeRequired: status.e2ee_required,
          e2eeEnabled: status.enabled,
          e2eeSetup: status.has_setup,
          e2eeKeyId: status.key_id,
          e2eeAuthority: status.authority,
          e2eeVerificationRequired: status.verification_required,
          e2eeError: status.error_message,
        },
      },
    });
  },

  applyMediaSnapshot: (snapshot) => {
    const state = get().joinState;
    if (state.status === "loading") {
      const existing = _bufferedMediaSnapshotsBySessionId.get(snapshot.session_id);
      if (
        !existing
        || snapshot.generation > existing.generation
        || (snapshot.generation === existing.generation
          && snapshot.revision > existing.revision)
      ) {
        _bufferedMediaSnapshotsBySessionId.set(snapshot.session_id, snapshot);
      }
      return;
    }
    if (state.status !== "success" || state.data.sessionId !== snapshot.session_id)
      return;
    const previous = state.data.nativeMedia;
    if (
      previous &&
      (snapshot.generation < previous.generation ||
        (snapshot.generation === previous.generation &&
          snapshot.revision <= previous.revision))
    ) {
      return;
    }
    const suppressed = _recentlyUnwatchedStreamKeysBySessionId.get(
      snapshot.session_id,
    );
    if (suppressed && suppressed.size > 0) {
      const subscribedNow = new Set<string>();
      for (const participant of snapshot.participants) {
        if (participant.local) continue;
        for (const publication of participant.publications) {
          if (
            publication.kind === "video"
            && !publication.muted
            && publication.subscription === "subscribed"
          ) {
            subscribedNow.add(
              voiceVideoStreamKey(state.data.roomId, {
                participantIdentity: participant.identity,
                trackSid: publication.id,
              }),
            );
          }
        }
      }
      for (const key of [...suppressed]) {
        if (!subscribedNow.has(key)) {
          suppressed.delete(key);
        }
      }
      if (suppressed.size === 0) {
        _recentlyUnwatchedStreamKeysBySessionId.delete(snapshot.session_id);
      }
    }
    const nextSession = applyNativeMediaSnapshot(
      state.data,
      snapshot,
      _recentlyUnwatchedStreamKeysBySessionId.get(snapshot.session_id),
    );
    useVoiceStore.setState({
      joinState: {
        ...state,
        data: nextSession,
      },
    });
    if (
      hasUnresolvedRemoteParticipantIdentity(
        nextSession.participants,
        nextSession.participantUserIds,
      )
    ) {
      get().applyRoomVoiceParticipantsChanged(
        state.data.clientId,
        state.data.roomId,
      );
    }
    if (previous) {
      applyNativeParticipantTransitions({
        previous,
        next: snapshot,
        previousUserIds: state.data.participantUserIds,
        nextUserIds: nextSession.participantUserIds,
        clientId: state.data.clientId,
        roomId: state.data.roomId,
        isBufferedReplay: _replayingBufferedMediaSnapshot,
        sessionIsDeafened: nextSession.isDeafened,
        joinedAtMs: state.data.joinedAtMs,
      });
    }
  },

  applyRoomVoiceParticipantsChanged: (clientId, roomId) => {
    const state = get().joinState;
    if (
      state.status !== "success"
      || state.data.clientId !== clientId
      || state.data.roomId !== roomId
      || typeof roomBridge.getRoomVoiceParticipants !== "function"
    ) {
      return;
    }
    const expectedSessionId = state.data.sessionId;
    void roomBridge
      .getRoomVoiceParticipants(clientId, roomId)
      .then((memberships) => {
        const current = get().joinState;
        if (
          current.status !== "success"
          || current.data.sessionId !== expectedSessionId
        ) {
          return;
        }
        const nextSession = applyNativeParticipantMemberships(
          current.data,
          memberships,
        );
        if (nextSession !== current.data) {
          useVoiceStore.setState({
            joinState: {
              ...current,
              data: nextSession,
            },
          });
        }
        const pendingByIdentity = _pendingUnresolvedJoinCueBySessionId.get(expectedSessionId);
        if (pendingByIdentity && nextSession.nativeMedia) {
          if (nextSession.isDeafened || nextSession.nativeMedia.audio.deafened) {
            _pendingUnresolvedJoinCueBySessionId.delete(expectedSessionId);
          } else {
            const currentRemoteRaw = new Set(
              nextSession.nativeMedia.participants
                .filter((participant) => !participant.local)
                .map((participant) => participant.identity),
            );
            let shouldChime = false;
            for (const [rawId, entry] of [...pendingByIdentity.entries()]) {
              if (!currentRemoteRaw.has(rawId)) {
                pendingByIdentity.delete(rawId);
                continue;
              }
              if (!isResolvedRemoteIdentity(rawId, nextSession.participantUserIds)) {
                // Keep waiting for a subsequent membership refresh when Matrix /sync lags LiveKit.
                continue;
              }
              pendingByIdentity.delete(rawId);
              if (
                !isWithinRemoteJoinGraceWindow(
                  entry.joinedAtMs,
                  entry.wasOutgoingRinging,
                  entry.snapshotAtMs,
                )
                && isResolvedRemoteIdentityNewAgainstKeys(
                  rawId,
                  entry.previousKeys,
                  nextSession.participantUserIds,
                )
              ) {
                shouldChime = true;
              }
            }
            if (pendingByIdentity.size === 0) {
              _pendingUnresolvedJoinCueBySessionId.delete(expectedSessionId);
            }
            if (shouldChime) {
              void playCommonSoundEvent("voice-chat-join");
            }
          }
        }
      })
      .catch(() => undefined);
  },

  applyExternalFocusConsentRequired: (request) => {
    const state = get().joinState;
    if (state.status !== "success" || state.data.sessionId !== request.session_id) {
      return;
    }
    if (
      useTrustedVoiceFocusStore
        .getState()
        .isOriginTrusted(request.client_id, request.focus_origin)
    ) {
      if (typeof voipBridge.approveRoomVoiceSubscriberFocus === "function") {
        void voipBridge
          .approveRoomVoiceSubscriberFocus(request.session_id, request.focus_origin)
          .catch(() => undefined);
      }
      return;
    }
    if (
      _declinedSubscriberFocusOriginsBySession
        .get(request.session_id)
        ?.has(request.focus_origin)
    ) {
      return;
    }
    const pending = get().pendingFocusConsent;
    if (
      pending?.kind === "subscriber"
      && pending.sessionId === request.session_id
      && pending.focusOrigin === request.focus_origin
    ) {
      return;
    }
    if (
      _subscriberConsentQueue.some(
        (entry) =>
          entry.sessionId === request.session_id
          && entry.focusOrigin === request.focus_origin,
      )
    ) {
      return;
    }
    const consent: PendingVoiceFocusConsent = {
      kind: "subscriber",
      attemptId: `subscriber:${request.session_id}:${request.focus_origin}`,
      sessionId: request.session_id,
      clientId: request.client_id,
      roomId: request.room_id,
      focusOrigin: request.focus_origin,
      focusUrl: request.focus_origin,
      ownFocusOrigin: request.own_focus_origin ?? null,
      source: "active_call_member",
      sourceUserId: request.source_user_id,
      sourceServerName: request.source_server_name,
    };
    if (pending === null) {
      useVoiceStore.setState({ pendingFocusConsent: consent });
    } else {
      _subscriberConsentQueue.push(consent);
    }
  },

  applyE2eeVerificationRequired: (sessionId) => {
    const state = get().joinState;
    if (state.status !== "success" || state.data.sessionId !== sessionId) return;
    useVoiceStore.setState({
      joinState: {
        ...state,
        data: { ...state.data, e2eeVerificationRequired: true },
      },
    });
  },

  applyE2eeError: (sessionId, message) => {
    const state = get().joinState;
    if (state.status !== "success" || state.data.sessionId !== sessionId) return;
    useVoiceStore.setState({
      joinState: {
        ...state,
        data: { ...state.data, e2eeError: message },
      },
    });
  },
}));

registerActiveWorkspaceResetter("voice-session", () => {
  void useVoiceStore.getState().leaveCall().catch(() => undefined);
});

_sessionLifecycleActions = new VoiceSessionLifecycleActions({
  getJoinState: () => useVoiceStore.getState().joinState,
  setJoinState: (joinState) => useVoiceStore.setState({ joinState }),
  detachActiveSession: (options) => _activeLiveKitSession.detach(options),
  releaseScreenShareInputAudio: (room) =>
    _localMedia.releaseScreenShareInputAudio(room),
  publishOutgoingCall,
});

_connectionStatsActions = new VoiceConnectionStatsActions({
  collector: createVoiceConnectionStatsCollector({
    getBrowserRoom: () => _activeLiveKitSession.getRoom(),
    getNativeStats: voipBridge.getRoomVoiceConnectionStats,
  }),
  getActiveSessionId: () => _activeLiveKitSession.getActiveSessionId(),
  getConnectionStats: () => useVoiceStore.getState().voiceConnectionStats,
  getJoinState: () => useVoiceStore.getState().joinState,
  setConnectionStats: (voiceConnectionStats) => useVoiceStore.setState({ voiceConnectionStats }),
});

_localMicrophoneActions = new VoiceLocalMicrophoneActions({
  microphone: _localMicrophone,
  getRoom: () => _activeLiveKitSession.getRoom(),
  getJoinState: () => useVoiceStore.getState().joinState,
  setJoinState: (joinState) => useVoiceStore.setState({ joinState }),
});

_localMediaActions = new VoiceLocalMediaActions({
  localMedia: _localMedia,
  getRoom: () => _activeLiveKitSession.getRoom(),
  getJoinState: () => useVoiceStore.getState().joinState,
  setJoinState: (joinState) => useVoiceStore.setState({ joinState }),
  readMediaPreferences: readActiveVoiceMediaPreferences,
  isMicrophoneEnabled: (session) =>
    _localMicrophone.isMicrophoneEnabled(session),
  usesNativeScreenShare: (session) => canUseNativeScreenShare(session),
  startNativeScreenShare: async (sessionId, preferences, audioSourceId, sourceReference) => {
    await voipBridge.startRoomVoiceScreenShare(
      sessionId,
      createNativeScreenShareConfig(preferences, audioSourceId, sourceReference),
    );
  },
  stopNativeScreenShare: (sessionId) =>
    voipBridge.stopRoomVoiceScreenShare(sessionId),
});

_remoteVideoWatchActions = new VoiceRemoteVideoWatchActions({
  mediaRecovery: _participantMediaRecovery,
  getRoom: () => _activeLiveKitSession.getRoom(),
  getJoinState: () => useVoiceStore.getState().joinState,
  setJoinState: (joinState) => useVoiceStore.setState({ joinState }),
  getSuppressedStreamKeys: (sessionId) =>
    _recentlyUnwatchedStreamKeysBySessionId.get(sessionId),
  setNativeRemoteVideoWatched: (
    sessionId,
    participantIdentity,
    trackSid,
    watched,
  ) =>
    voipBridge.setRoomVoiceRemoteVideoWatched(
      sessionId,
      participantIdentity,
      trackSid,
      watched,
    ),
});

_sessionJoinActions = new VoiceSessionJoinActions({
  detachActiveSession: (options) => _activeLiveKitSession.detach(options),
  getActiveSessionId: () => _activeLiveKitSession.getActiveSessionId(),
  getJoinState: () => useVoiceStore.getState().joinState,
  isFocusOriginTrusted: (clientId, origin) =>
    useTrustedVoiceFocusStore.getState().isOriginTrusted(clientId, origin),
  localMedia: _localMedia,
  localMicrophone: _localMicrophone,
  publishOutgoingCall,
  readMediaPreferences: readActiveVoiceMediaPreferences,
  setActiveSessionId: (sessionId) =>
    _activeLiveKitSession.setActiveSessionId(sessionId),
  setJoinState: (joinState) => useVoiceStore.setState({ joinState }),
  setPendingFocusConsent: (pendingFocusConsent) =>
    useVoiceStore.setState({ pendingFocusConsent }),
  trustFocusOrigin: (clientId, origin) =>
    useTrustedVoiceFocusStore.getState().trustOrigin(clientId, origin),
});

subscribePreferenceCommits(({ key, value }) => {
  if (!voiceMediaPreferenceKeys.has(key)) return;
  const state = useVoiceStore.getState().joinState;
  if (
    key === preferenceKeys.voipNoiseGate &&
    typeof value === "boolean" &&
    state.status === "success" &&
    state.data.nativeMedia
  ) {
    void voipBridge
      .setRoomVoiceAudioProcessing(state.data.sessionId, {
        ...state.data.nativeMedia.audio.processing,
        noise_suppression: value,
      })
      .catch(() => undefined);
  }
  void _localMediaActions.restartActiveLocalMediaWithPreferences();
});
