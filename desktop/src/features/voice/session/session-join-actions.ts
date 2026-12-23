import { toast } from "sonner";
import { CoreCommandError } from "@/core/bridge/common";
import * as roomBridge from "@/core/bridge/rooms";
import * as voipBridge from "@/core/bridge/voip";
import type { VoipAudioSessionConfig, VoipFocusResolution } from "@/core/types";
import { playCommonSoundEvent } from "@/features/notifications";
import {
  getActiveAudioInputDeviceId,
  getActiveAudioOutputDeviceId,
  isSystemDefaultAudioDeviceId,
} from "@/shared/audio-device-service";
import type {
  DetachedLiveKitSession,
  DetachActiveLiveKitSessionOptions,
} from "./active-livekit-session";
import {
  clearOutgoingRing,
  clearOutgoingRingForRoom,
  maybeStartOutgoingDirectCallRing,
  type OutgoingCallPublisher,
} from "../calls/call-ringing";
import type { VoiceLocalMicrophoneController } from "../media/local-microphone";
import type { VoiceLocalMediaController } from "../media/local-media";
import type { VoiceMediaPreferences } from "../media/publish-options";
import { serializeVoiceError } from "../model/voice-errors";
import { markVoiceJoinPerformance } from "../model/voice-join-performance";
import type {
  JoinVoiceRoomOptions,
  PendingVoiceFocusConsent,
  VoiceJoinState,
} from "../model/voice-types";
import { createNativeVoiceSessionSnapshot } from "./session";
import {
  selectMutedRemoteParticipantCaptureAudioUserIds,
  selectMutedRemoteParticipantUserIds,
  useRemoteParticipantAudioPreferenceStore,
} from "../state/remote-participant-audio-preferences";
import {
  VoiceJoinAttemptCoordinator,
  type VoiceJoinAttempt,
} from "./join-attempt-coordinator";

type VoiceJoinLocalMedia = Pick<
  VoiceLocalMediaController,
  "releaseScreenShareInputAudio"
>;

interface VoiceSessionJoinActionsOptions {
  detachActiveSession: (
    options?: DetachActiveLiveKitSessionOptions,
  ) => DetachedLiveKitSession;
  getActiveSessionId: () => string | null;
  getJoinState: () => VoiceJoinState;
  isFocusOriginTrusted: (clientId: string, origin: string) => boolean;
  localMedia: VoiceJoinLocalMedia;
  localMicrophone: VoiceLocalMicrophoneController;
  publishOutgoingCall: OutgoingCallPublisher;
  readMediaPreferences: (clientId: string) => Promise<VoiceMediaPreferences>;
  setActiveSessionId: (sessionId: string | null) => void;
  setJoinState: (joinState: VoiceJoinState) => void;
  setPendingFocusConsent: (consent: PendingVoiceFocusConsent | null) => void;
  trustFocusOrigin: (clientId: string, origin: string) => void;
}

type FocusConsentDecision = "cancel" | "once" | "trust";

function isExternalFocusConsentError(error: unknown): boolean {
  return (
    error instanceof CoreCommandError
    && error.code === "VoipExternalFocusConsentRequired"
  );
}

function isVoipJoinPermissionDeniedError(error: unknown): boolean {
  return (
    error instanceof CoreCommandError
    && error.code === "VoipJoinPermissionDenied"
  );
}

interface VoiceJoinAttemptRuntime {
  attempt: VoiceJoinAttempt;
  joinedSessionId: string | null;
  endedSessionIds: Set<string>;
  rustCleanup: Promise<void> | null;
  completion: Promise<void>;
  resolveCompletion: () => void;
}

function createAttemptRuntime(attempt: VoiceJoinAttempt): VoiceJoinAttemptRuntime {
  let resolveCompletion: () => void = () => undefined;
  const completion = new Promise<void>((resolve) => {
    resolveCompletion = resolve;
  });
  return {
    attempt,
    joinedSessionId: null,
    endedSessionIds: new Set(),
    rustCleanup: null,
    completion,
    resolveCompletion,
  };
}

class VoiceJoinCancelledError extends Error {
  constructor() {
    super("Voice join cancelled");
    this.name = "VoiceJoinCancelledError";
  }
}

function nativeAudioConfig(
  preferences: VoiceMediaPreferences,
  loadingState: Extract<VoiceJoinState, { status: "loading" }>,
): VoipAudioSessionConfig {
  const inputDeviceId = getActiveAudioInputDeviceId();
  const outputDeviceId = getActiveAudioOutputDeviceId();
  return {
    input_device_id: isSystemDefaultAudioDeviceId(inputDeviceId)
      ? null
      : inputDeviceId,
    output_device_id: isSystemDefaultAudioDeviceId(outputDeviceId)
      ? null
      : outputDeviceId,
    processing: {
      echo_cancellation: true,
      noise_suppression: preferences.noiseSuppression,
      automatic_gain_control: true,
    },
    microphone_muted: loadingState.manualMuted,
    deafened: loadingState.isDeafened,
  };
}

export class VoiceSessionJoinActions {
  private readonly attempts = new VoiceJoinAttemptCoordinator();
  private readonly runtimes = new Map<string, VoiceJoinAttemptRuntime>();
  private readonly latestCompletionByRoom = new Map<string, Promise<void>>();
  private pendingConsent: {
    attemptId: string;
    resolve: (decision: FocusConsentDecision) => void;
  } | null = null;

  constructor(private readonly options: VoiceSessionJoinActionsOptions) {}

  approveExternalFocus(trustPermanently: boolean): void {
    this.resolvePendingConsent(trustPermanently ? "trust" : "once");
  }

  cancelExternalFocusConsent(): void {
    this.resolvePendingConsent("cancel");
  }

  async joinRoom(
    clientId: string,
    roomId: string,
    options?: JoinVoiceRoomOptions,
  ): Promise<void> {
    const callIntent = options?.callIntent;
    const result = this.attempts.begin(clientId, roomId);
    if (result.kind === "duplicate") return;

    const { attempt, superseded } = result;
    const roomKey = `${clientId}\u0000${roomId}`;
    const sameRoomPredecessor = this.latestCompletionByRoom.get(roomKey);
    const runtime = createAttemptRuntime(attempt);
    this.runtimes.set(attempt.attemptId, runtime);
    this.latestCompletionByRoom.set(roomKey, runtime.completion);

    const previousJoinState = this.options.getJoinState();
    const restoreStateBeforeConsent = (): VoiceJoinState =>
      previousJoinState.status === "success"
      && this.options.getActiveSessionId() === previousJoinState.data.sessionId
        ? previousJoinState
        : { status: "uninitialized" };

    markVoiceJoinPerformance(attempt, "requested");
    this.options.setJoinState({
      status: "loading",
      ...attempt,
      manualMuted: false,
      isDeafened: false,
    });
    clearOutgoingRing(this.options.publishOutgoingCall);

    if (superseded) {
      this.cancelPendingConsentForAttempt(superseded.attemptId);
      const supersededRuntime = this.runtimes.get(superseded.attemptId);
      if (supersededRuntime) void this.cleanupAttempt(supersededRuntime);
    }

    const participantMembershipsPromise = roomBridge
      .getRoomVoiceParticipants(clientId, roomId)
      .catch(() => []);
    const preferencesPromise = this.options.readMediaPreferences(clientId);

    try {
      if (sameRoomPredecessor) await sameRoomPredecessor;
      this.assertCurrent(attempt);

      let joinResult: Awaited<ReturnType<typeof voipBridge.joinRoomVoice>> | null = null;
      let initialTransmission = this.options.localMicrophone.microphoneTransmissionState();
      let appliedMutedRemoteUserIds: string[] = [];
      let appliedMutedRemoteCaptureAudioUserIds: string[] = [];

      for (let consentRound = 0; consentRound < 2; consentRound += 1) {
        const approvedFocusOrigin = await this.resolveApprovedFocusOrigin(
          attempt,
          clientId,
          roomId,
          restoreStateBeforeConsent,
        );
        this.assertCurrent(attempt);

        const currentState = this.options.getJoinState();
        if (currentState.status !== "loading" || currentState.attemptId !== attempt.attemptId) {
          this.options.setJoinState({
            status: "loading",
            ...attempt,
            manualMuted: false,
            isDeafened: false,
          });
        }

        await this.disconnectLegacyRendererSession();
        this.assertCurrent(attempt);

        const preferences = await preferencesPromise;
        const loadingState = this.currentLoadingState(attempt);
        this.options.localMicrophone.setManualMuted(loadingState.manualMuted);
        initialTransmission =
          this.options.localMicrophone.microphoneTransmissionState();
        const remoteAudioPrefs = useRemoteParticipantAudioPreferenceStore.getState();
        appliedMutedRemoteUserIds = selectMutedRemoteParticipantUserIds(
          remoteAudioPrefs,
          clientId,
        );
        appliedMutedRemoteCaptureAudioUserIds =
          selectMutedRemoteParticipantCaptureAudioUserIds(
            remoteAudioPrefs,
            clientId,
          );

        markVoiceJoinPerformance(attempt, "rust-command-started");
        try {
          if (callIntent !== undefined) {
            joinResult = await voipBridge.joinRoomVoice(
              clientId,
              roomId,
              nativeAudioConfig(preferences, loadingState),
              initialTransmission.enabled,
              initialTransmission.revision,
              approvedFocusOrigin,
              appliedMutedRemoteUserIds,
              appliedMutedRemoteCaptureAudioUserIds,
              callIntent,
            );
          } else if (appliedMutedRemoteCaptureAudioUserIds.length > 0) {
            joinResult = await voipBridge.joinRoomVoice(
              clientId,
              roomId,
              nativeAudioConfig(preferences, loadingState),
              initialTransmission.enabled,
              initialTransmission.revision,
              approvedFocusOrigin,
              appliedMutedRemoteUserIds,
              appliedMutedRemoteCaptureAudioUserIds,
            );
          } else if (appliedMutedRemoteUserIds.length > 0) {
            joinResult = await voipBridge.joinRoomVoice(
              clientId,
              roomId,
              nativeAudioConfig(preferences, loadingState),
              initialTransmission.enabled,
              initialTransmission.revision,
              approvedFocusOrigin,
              appliedMutedRemoteUserIds,
            );
          } else if (approvedFocusOrigin) {
            joinResult = await voipBridge.joinRoomVoice(
              clientId,
              roomId,
              nativeAudioConfig(preferences, loadingState),
              initialTransmission.enabled,
              initialTransmission.revision,
              approvedFocusOrigin,
            );
          } else {
            joinResult = await voipBridge.joinRoomVoice(
              clientId,
              roomId,
              nativeAudioConfig(preferences, loadingState),
              initialTransmission.enabled,
              initialTransmission.revision,
            );
          }
          break;
        } catch (joinError) {
          if (consentRound === 0 && isExternalFocusConsentError(joinError)) {
            continue;
          }
          throw joinError;
        }
      }

      if (!joinResult) {
        throw new Error("Voice join failed before connecting");
      }

      const result = joinResult;
      runtime.joinedSessionId = result.session_id;
      markVoiceJoinPerformance(attempt, "rust-command-completed", {
        sessionId: result.session_id,
      });
      this.assertCurrent(attempt);

      let appliedTransmissionRevision = initialTransmission.revision;
      while (true) {
        const latestTransmission =
          this.options.localMicrophone.microphoneTransmissionState();
        if (latestTransmission.revision === appliedTransmissionRevision) break;
        await voipBridge.setRoomVoiceMicrophoneTransmissionEnabled(
          result.session_id,
          latestTransmission.enabled,
          latestTransmission.revision,
        );
        appliedTransmissionRevision = latestTransmission.revision;
        this.assertCurrent(attempt);
      }
      const participantMemberships = await participantMembershipsPromise;
      this.assertCurrent(attempt);
      const appliedMutedSet = new Set(appliedMutedRemoteUserIds);
      const appliedCaptureMutedSet = new Set(appliedMutedRemoteCaptureAudioUserIds);
      while (true) {
        const latestTransmission =
          this.options.localMicrophone.microphoneTransmissionState();
        if (latestTransmission.revision !== appliedTransmissionRevision) {
          await voipBridge.setRoomVoiceMicrophoneTransmissionEnabled(
            result.session_id,
            latestTransmission.enabled,
            latestTransmission.revision,
          );
          appliedTransmissionRevision = latestTransmission.revision;
          this.assertCurrent(attempt);
          continue;
        }
        const remoteAudioPrefs = useRemoteParticipantAudioPreferenceStore.getState();
        if (typeof voipBridge.setRoomVoiceRemoteParticipantMuted === "function") {
          const latestMutedSet = new Set(
            selectMutedRemoteParticipantUserIds(remoteAudioPrefs, clientId),
          );
          let nextVoiceChange: { userId: string; muted: boolean } | null = null;
          for (const userId of new Set([...appliedMutedSet, ...latestMutedSet])) {
            const wasMuted = appliedMutedSet.has(userId);
            const isMuted = latestMutedSet.has(userId);
            if (wasMuted !== isMuted) {
              nextVoiceChange = { userId, muted: isMuted };
              break;
            }
          }
          if (nextVoiceChange) {
            await voipBridge.setRoomVoiceRemoteParticipantMuted(
              result.session_id,
              nextVoiceChange.userId,
              nextVoiceChange.muted,
            );
            if (nextVoiceChange.muted) {
              appliedMutedSet.add(nextVoiceChange.userId);
            } else {
              appliedMutedSet.delete(nextVoiceChange.userId);
            }
            this.assertCurrent(attempt);
            continue;
          }
        }
        if (typeof voipBridge.setRoomVoiceRemoteCaptureAudioMuted === "function") {
          const latestCaptureMutedSet = new Set(
            selectMutedRemoteParticipantCaptureAudioUserIds(remoteAudioPrefs, clientId),
          );
          let nextCaptureChange: { userId: string; muted: boolean } | null = null;
          for (const userId of new Set([
            ...appliedCaptureMutedSet,
            ...latestCaptureMutedSet,
          ])) {
            const wasMuted = appliedCaptureMutedSet.has(userId);
            const isMuted = latestCaptureMutedSet.has(userId);
            if (wasMuted !== isMuted) {
              nextCaptureChange = { userId, muted: isMuted };
              break;
            }
          }
          if (nextCaptureChange) {
            await voipBridge.setRoomVoiceRemoteCaptureAudioMuted(
              result.session_id,
              nextCaptureChange.userId,
              nextCaptureChange.muted,
            );
            if (nextCaptureChange.muted) {
              appliedCaptureMutedSet.add(nextCaptureChange.userId);
            } else {
              appliedCaptureMutedSet.delete(nextCaptureChange.userId);
            }
            this.assertCurrent(attempt);
            continue;
          }
        }
        break;
      }
      this.options.setActiveSessionId(result.session_id);
      const voiceSession = {
        ...this.options.localMicrophone.withLocalVoiceState(
          createNativeVoiceSessionSnapshot({
            media: result.media,
            sessionId: result.session_id,
            roomId,
            clientId,
            liveKitServerUrl: result.livekit_server_url,
            e2eeStatus: result.e2ee_status,
            participantMemberships,
          }),
        ),
        joinedAtMs: Date.now(),
      };
      this.options.setJoinState({
        status: "success",
        data: voiceSession,
        attemptId: attempt.attemptId,
        startedAt: attempt.startedAt,
      });
      this.attempts.complete(attempt);
      markVoiceJoinPerformance(attempt, "connected-committed", {
        sessionId: result.session_id,
      });
      void playCommonSoundEvent("voice-chat-join");

      void maybeStartOutgoingDirectCallRing({
        clientId,
        roomId,
        callMemberEventId: result.call_member_event_id,
        callIntent,
        existingParticipantCount: new Set(
          participantMemberships.map((participant) => participant.user_id),
        ).size,
        hasRemoteParticipants: () =>
          result.media.participants.some((participant) => !participant.local),
        isActiveSession: () =>
          this.options.getActiveSessionId() === result.session_id,
        publish: this.options.publishOutgoingCall,
      }).catch(() => undefined);
    } catch (error) {
      if (
        error instanceof VoiceJoinCancelledError ||
        !this.attempts.isCurrent(attempt)
      ) {
        await this.cleanupAttempt(runtime);
        return;
      }

      const serialized = serializeVoiceError(error);
      this.attempts.complete(attempt);
      attempt.cancelled = true;
      clearOutgoingRingForRoom(roomId, this.options.publishOutgoingCall);
      await this.cleanupAttempt(runtime);
      const currentState = this.options.getJoinState();
      if (
        currentState.status !== "loading" ||
        currentState.attemptId !== attempt.attemptId
      ) {
        return;
      }
      markVoiceJoinPerformance(attempt, "failed", {
        error: serialized.message,
      });
      toast.error(serialized.message);
      if (
        isVoipJoinPermissionDeniedError(error)
        && previousJoinState.status === "success"
        && !runtime.endedSessionIds.has(previousJoinState.data.sessionId)
      ) {
        const stillAttached =
          this.options.getActiveSessionId() === previousJoinState.data.sessionId;
        if (stillAttached) {
          this.options.setJoinState(previousJoinState);
          return;
        }
        if (previousJoinState.data.nativeMedia) {
          this.options.setActiveSessionId(previousJoinState.data.sessionId);
          this.options.localMicrophone.setManualMuted(previousJoinState.data.isMuted);
          this.options.setJoinState(previousJoinState);
          return;
        }
      }
      this.options.setJoinState({
        status: "failure",
        error: serialized.message,
        failedAt: performance.now(),
        attemptId: attempt.attemptId,
        clientId,
        roomId,
        startedAt: attempt.startedAt,
      });
    } finally {
      this.cancelPendingConsentForAttempt(attempt.attemptId);
      runtime.resolveCompletion();
      this.runtimes.delete(attempt.attemptId);
      if (this.latestCompletionByRoom.get(roomKey) === runtime.completion) {
        this.latestCompletionByRoom.delete(roomKey);
      }
    }
  }

  abandonSessionSetup(sessionId: string): void {
    // The end event may arrive before the join command's response. Remember it
    // for pending attempts so a late response cannot revive the ended session.
    for (const runtime of this.runtimes.values()) {
      runtime.endedSessionIds.add(sessionId);
    }
  }

  async cancelJoin(): Promise<void> {
    const attempt = this.attempts.cancelCurrent();
    if (!attempt) {
      this.cancelExternalFocusConsent();
      return;
    }
    this.cancelPendingConsentForAttempt(attempt.attemptId);

    const state = this.options.getJoinState();
    if (state.status === "loading" && state.attemptId === attempt.attemptId) {
      this.options.setJoinState({ status: "uninitialized" });
    }
    markVoiceJoinPerformance(attempt, "cancelled", { reason: "user" });
    clearOutgoingRingForRoom(attempt.roomId, this.options.publishOutgoingCall);

    const runtime = this.runtimes.get(attempt.attemptId);
    if (runtime) await this.cleanupAttempt(runtime);
  }

  private async resolveApprovedFocusOrigin(
    attempt: VoiceJoinAttempt,
    clientId: string,
    roomId: string,
    restoreStateBeforeConsent: () => VoiceJoinState,
  ): Promise<string | null> {
    if (typeof voipBridge.resolveRoomVoiceFocus !== "function") {
      return null;
    }
    const resolution: VoipFocusResolution = await voipBridge.resolveRoomVoiceFocus(
      clientId,
      roomId,
    );
    this.assertCurrent(attempt);
    if (!resolution.requires_consent) {
      return null;
    }
    if (this.options.isFocusOriginTrusted(clientId, resolution.focus_origin)) {
      return resolution.focus_origin;
    }

    // Do not show a connecting state or disrupt an existing call while awaiting approval.
    const currentState = this.options.getJoinState();
    if (currentState.status === "loading" && currentState.attemptId === attempt.attemptId) {
      this.options.setJoinState(restoreStateBeforeConsent());
    }

    const decision = await this.requestFocusConsent({
      kind: "join",
      attemptId: attempt.attemptId,
      clientId,
      roomId,
      focusOrigin: resolution.focus_origin,
      focusUrl: resolution.focus_url,
      ownFocusOrigin: resolution.own_focus_origin,
      source: resolution.source,
      sourceUserId: resolution.source_user_id,
      sourceServerName: resolution.source_server_name,
    });
    this.assertCurrent(attempt);

    if (decision === "cancel") {
      this.attempts.complete(attempt);
      attempt.cancelled = true;
      clearOutgoingRingForRoom(roomId, this.options.publishOutgoingCall);
      throw new VoiceJoinCancelledError();
    }
    if (decision === "trust") {
      this.options.trustFocusOrigin(clientId, resolution.focus_origin);
    }
    return resolution.focus_origin;
  }

  private requestFocusConsent(
    consent: PendingVoiceFocusConsent,
  ): Promise<FocusConsentDecision> {
    this.resolvePendingConsent("cancel");
    this.options.setPendingFocusConsent(consent);
    return new Promise<FocusConsentDecision>((resolve) => {
      this.pendingConsent = {
        attemptId: consent.attemptId,
        resolve,
      };
    });
  }

  private cancelPendingConsentForAttempt(attemptId: string): void {
    if (this.pendingConsent?.attemptId === attemptId) {
      this.resolvePendingConsent("cancel");
    }
  }

  private resolvePendingConsent(decision: FocusConsentDecision): void {
    const pending = this.pendingConsent;
    if (!pending) return;
    this.pendingConsent = null;
    this.options.setPendingFocusConsent(null);
    pending.resolve(decision);
  }

  private currentLoadingState(
    attempt: VoiceJoinAttempt,
  ): Extract<VoiceJoinState, { status: "loading" }> {
    const state = this.options.getJoinState();
    if (state.status !== "loading" || state.attemptId !== attempt.attemptId) {
      throw new VoiceJoinCancelledError();
    }
    return state;
  }

  private assertCurrent(attempt: VoiceJoinAttempt): void {
    if (!this.attempts.isCurrent(attempt)) throw new VoiceJoinCancelledError();
    const runtime = this.runtimes.get(attempt.attemptId);
    if (
      runtime?.joinedSessionId &&
      runtime.endedSessionIds.has(runtime.joinedSessionId)
    ) {
      throw new Error("Voice session ended while joining");
    }
  }

  private async disconnectLegacyRendererSession(): Promise<void> {
    const { room, worker } = this.options.detachActiveSession({
      resetMicrophone: "session",
    });
    await this.options.localMedia.releaseScreenShareInputAudio(room);
    if (room) await room.disconnect().catch(() => undefined);
    worker?.terminate();
  }

  private async cleanupAttempt(runtime: VoiceJoinAttemptRuntime): Promise<void> {
    if (
      runtime.joinedSessionId &&
      this.options.getActiveSessionId() === runtime.joinedSessionId
    ) {
      this.options.detachActiveSession({ resetMicrophone: "session" });
    }
    if (runtime.joinedSessionId && !runtime.rustCleanup) {
      runtime.rustCleanup = voipBridge
        .leaveCall(runtime.joinedSessionId)
        .catch(() => undefined);
    }
    await (runtime.rustCleanup ?? Promise.resolve());
    markVoiceJoinPerformance(runtime.attempt, "cleanup-completed");
  }
}
