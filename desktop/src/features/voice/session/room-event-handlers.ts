import type {
  LocalTrackPublication,
  Participant,
  RemoteTrack,
  RemoteTrackPublication,
  Room,
  TrackPublication,
} from "livekit-client";
import { RoomEvent, Track } from "livekit-client";
import type { VoipRoomParticipant } from "@/core/types";
import {
  collectParticipants,
  collectSubscribedRemoteVideoStreamKeys,
  isShareableVideoSource,
  withMediaTrackState,
} from "../media/publications";
import {
  attachRemoteAudioTrack,
  detachRemoteAudioTrack,
  setRemoteAudioPlaybackContext,
} from "../media/remote-audio-playback";
import {
  localPublicationDebugDetails,
  logVoiceDebug,
  remoteTrackPublicationDebugDetails,
  trackPublicationDebugDetails,
} from "../model/voice-debug";
import type { VoiceState } from "../model/voice-types";
import { createParticipantUserIdMap } from "@/shared/matrix-participant-identity";

type VoiceJoinState = VoiceState["joinState"];

const PARTICIPANT_IDENTITY_REFRESH_RETRY_DELAYS_MS = [
  500,
  1_500,
  3_000,
  5_000,
  10_000,
] as const;

interface VoiceRoomEventHandlersOptions {
  room: Room;
  roomId: string;
  sessionId: string;
  e2eeRequired: boolean;
  loadParticipantMemberships: () => Promise<
    readonly VoipRoomParticipant[]
  >;
  getJoinState: () => VoiceJoinState;
  setJoinState: (joinState: VoiceJoinState) => void;
  clearOutgoingRing: () => void;
  leaveIfDirectRoomEmpty: () => void;
  hasBufferedParticipantKey: (
    participantIdentity: string,
    sessionId: string,
  ) => boolean;
  applyParticipantKey: (
    participantIdentity: string,
    sessionId: string,
  ) => Promise<boolean>;
  recoverParticipantMedia: (
    participantIdentity: string,
    sessionId: string,
  ) => void;
  getSuppressedStreamKeys?: (sessionId: string) => Set<string> | undefined;
  onRoomDisconnected: () => void;
}

export function registerVoiceRoomEventHandlers({
  room,
  roomId,
  sessionId,
  e2eeRequired,
  loadParticipantMemberships,
  getJoinState,
  setJoinState,
  clearOutgoingRing,
  leaveIfDirectRoomEmpty,
  hasBufferedParticipantKey,
  applyParticipantKey,
  recoverParticipantMedia,
  getSuppressedStreamKeys,
  onRoomDisconnected,
}: VoiceRoomEventHandlersOptions): void {
  let participantIdentityRefreshGeneration = 0;

  const resolveActiveSuppressedStreamKeys = (
    targetRoomId: string,
  ): ReadonlySet<string> | undefined => {
    const suppressed = getSuppressedStreamKeys?.(sessionId);
    if (!suppressed || suppressed.size === 0) return undefined;
    const subscribedNow = new Set(
      collectSubscribedRemoteVideoStreamKeys(room, targetRoomId),
    );
    for (const key of [...suppressed]) {
      if (!subscribedNow.has(key)) {
        suppressed.delete(key);
      }
    }
    return suppressed.size > 0 ? suppressed : undefined;
  };

  const syncMediaTracks = () => {
    const state = getJoinState();
    if (state.status !== "success") return;
    const suppressed = resolveActiveSuppressedStreamKeys(state.data.roomId);
    setJoinState({
      status: "success",
      data: suppressed
        ? withMediaTrackState(state.data, room, suppressed)
        : withMediaTrackState(state.data, room),
    });
  };

  const refreshParticipants = () => {
    logVoiceDebug("[voice] participants:refresh", {
      roomId,
      localIdentity: room.localParticipant.identity,
      remoteIdentities: Array.from(room.remoteParticipants.values()).map(
        (participant) => participant.identity,
      ),
    });
    const state = getJoinState();
    if (state.status !== "success") return;
    const suppressed = resolveActiveSuppressedStreamKeys(state.data.roomId);
    const nextSession = {
      ...state.data,
      participants: collectParticipants(room),
    };
    setJoinState({
      status: "success",
      data: suppressed
        ? withMediaTrackState(nextSession, room, suppressed)
        : withMediaTrackState(nextSession, room),
    });
  };

  const refreshParticipantUserIds = async (): Promise<boolean> => {
    const memberships = await loadParticipantMemberships().catch(() => null);
    if (!memberships) return true;
    const state = getJoinState();
    if (
      state.status !== "success" ||
      state.data.sessionId !== sessionId
    ) {
      return false;
    }
    const participantIdentities = collectParticipants(room);
    const refreshedParticipantUserIds = createParticipantUserIdMap(
      participantIdentities,
      memberships,
    );
    const participantUserIds = Object.fromEntries(
      participantIdentities.flatMap((identity) => {
        const userId = refreshedParticipantUserIds[identity]
          ?? state.data.participantUserIds[identity];
        return userId ? [[identity, userId]] : [];
      }),
    );
    setRemoteAudioPlaybackContext(state.data.clientId, participantUserIds);
    setJoinState({
      status: "success",
      data: {
        ...state.data,
        participantUserIds,
      },
    });
    return Array.from(room.remoteParticipants.values()).some(
      (participant) => !participantUserIds[participant.identity],
    );
  };

  const refreshParticipantUserIdsWithRetry = () => {
    const generation = ++participantIdentityRefreshGeneration;
    const run = async (attempt: number): Promise<void> => {
      const hasUnresolvedRemoteParticipants = await refreshParticipantUserIds();
      if (
        generation !== participantIdentityRefreshGeneration
        || !hasUnresolvedRemoteParticipants
      ) {
        return;
      }
      const delayIndex = Math.min(
        attempt,
        PARTICIPANT_IDENTITY_REFRESH_RETRY_DELAYS_MS.length - 1,
      );
      globalThis.setTimeout(
        () => void run(attempt + 1),
        PARTICIPANT_IDENTITY_REFRESH_RETRY_DELAYS_MS[delayIndex],
      );
    };
    void run(0);
  };

  room.on(RoomEvent.ParticipantConnected, (participant: Participant) => {
    logVoiceDebug("[voice] participant:connected", {
      roomId,
      participantIdentity: participant.identity,
    });
    clearOutgoingRing();
    void applyParticipantKey(participant.identity, sessionId);
    refreshParticipants();
    refreshParticipantUserIdsWithRetry();
  });

  room.on(RoomEvent.ParticipantDisconnected, (participant: Participant) => {
    logVoiceDebug("[voice] participant:disconnected", {
      roomId,
      participantIdentity: participant.identity,
    });
    refreshParticipants();
    refreshParticipantUserIdsWithRetry();
    if (room.remoteParticipants.size === 0) {
      leaveIfDirectRoomEmpty();
    }
  });

  room.on(RoomEvent.ActiveSpeakersChanged, (speakers: Participant[]) => {
    logVoiceDebug("[voice] speakers:changed", {
      roomId,
      speakers: speakers.map((speaker) => speaker.identity),
    });
    const state = getJoinState();
    if (state.status !== "success") return;
    setJoinState({
      status: "success",
      data: {
        ...state.data,
        activeSpeakers: speakers.map((p) => p.identity),
      },
    });
  });

  const updateMuteState = (
    publication: TrackPublication,
    participant: Participant,
  ) => {
    logVoiceDebug(
      publication.isMuted ? "[voice] track:muted" : "[voice] track:unmuted",
      {
        roomId,
        participantIdentity: participant.identity,
        publication: trackPublicationDebugDetails(publication),
      },
    );
    if (
      publication.kind === Track.Kind.Video &&
      isShareableVideoSource(publication.source)
    ) {
      syncMediaTracks();
      return;
    }
    if (publication.kind !== Track.Kind.Audio) return;
    syncMediaTracks();
    if (publication.source !== Track.Source.Microphone) return;
    const state = getJoinState();
    if (state.status !== "success") return;
    setJoinState({
      status: "success",
      data: {
        ...state.data,
        participantMuteStates: {
          ...state.data.participantMuteStates,
          [participant.identity]: publication.isMuted,
        },
      },
    });
  };

  room.on(RoomEvent.TrackMuted, updateMuteState);
  room.on(RoomEvent.TrackUnmuted, updateMuteState);

  room.on(
    RoomEvent.TrackPublished,
    (publication: RemoteTrackPublication, participant: Participant) => {
      logVoiceDebug("[voice] track:published", {
        roomId,
        participantIdentity: participant.identity,
        publication: remoteTrackPublicationDebugDetails(publication),
      });
      if (e2eeRequired) {
        const hasKnownParticipantKey = hasBufferedParticipantKey(
          participant.identity,
          sessionId,
        );
        void applyParticipantKey(participant.identity, sessionId).then(
          (applied) => {
            if (!applied && hasKnownParticipantKey) {
              recoverParticipantMedia(participant.identity, sessionId);
            }
          },
        );
      } else {
        recoverParticipantMedia(participant.identity, sessionId);
      }
      syncMediaTracks();
    },
  );

  room.on(
    RoomEvent.TrackUnpublished,
    (publication: RemoteTrackPublication, participant: Participant) => {
      logVoiceDebug("[voice] track:unpublished", {
        roomId,
        participantIdentity: participant.identity,
        publication: remoteTrackPublicationDebugDetails(publication),
      });
      syncMediaTracks();
    },
  );

  room.on(
    RoomEvent.LocalTrackPublished,
    (publication: LocalTrackPublication, participant: Participant) => {
      logVoiceDebug("[voice] local-track:published", {
        roomId,
        participantIdentity: participant.identity,
        ...localPublicationDebugDetails(publication),
      });
      syncMediaTracks();
    },
  );

  room.on(
    RoomEvent.LocalTrackUnpublished,
    (publication: LocalTrackPublication, participant: Participant) => {
      logVoiceDebug("[voice] local-track:unpublished", {
        roomId,
        participantIdentity: participant.identity,
        ...localPublicationDebugDetails(publication),
      });
      syncMediaTracks();
    },
  );

  room.on(
    RoomEvent.TrackSubscribed,
    (
      track: RemoteTrack,
      publication: RemoteTrackPublication,
      participant: Participant,
    ) => {
      logVoiceDebug("[voice] track:subscribed", {
        roomId,
        participantIdentity: participant.identity,
        trackKind: track.kind,
        publication: remoteTrackPublicationDebugDetails(publication),
      });
      attachRemoteAudioTrack(track, publication, participant);
      refreshParticipantUserIdsWithRetry();
      if (track.kind === Track.Kind.Video || track.kind === Track.Kind.Audio) {
        syncMediaTracks();
      }
    },
  );

  room.on(
    RoomEvent.TrackUnsubscribed,
    (
      track: RemoteTrack,
      publication: RemoteTrackPublication,
      participant: Participant,
    ) => {
      logVoiceDebug("[voice] track:unsubscribed", {
        roomId,
        participantIdentity: participant.identity,
        trackKind: track.kind,
        publication: remoteTrackPublicationDebugDetails(publication),
      });
      detachRemoteAudioTrack(publication, participant);
      if (track.kind === Track.Kind.Video || track.kind === Track.Kind.Audio) {
        syncMediaTracks();
      }
    },
  );

  room.on(
    RoomEvent.TrackSubscriptionFailed,
    (trackSid: string, participant: Participant, reason?: unknown) => {
      const message = describeTrackSubscriptionFailure(reason);
      logVoiceDebug("[voice] track:subscription-failed", {
        roomId,
        participantIdentity: participant.identity,
        trackSid,
        reason: message,
      });
    },
  );

  room.on(RoomEvent.EncryptionError, (error) => {
    console.error("[voice] e2ee:error", {
      roomId,
      error: error instanceof Error ? error.message : String(error),
    });
    const state = getJoinState();
    if (state.status !== "success") return;
    setJoinState({
      status: "success",
      data: {
        ...state.data,
        e2eeError: error instanceof Error ? error.message : String(error),
      },
    });
  });

  room.on(RoomEvent.Reconnected, () => {
    refreshParticipants();
    refreshParticipantUserIdsWithRetry();
  });

  room.on(RoomEvent.Disconnected, () => {
    participantIdentityRefreshGeneration += 1;
    logVoiceDebug("[voice] room:disconnected", { roomId });
    onRoomDisconnected();
  });
}

function describeTrackSubscriptionFailure(reason: unknown): string | null {
  if (reason instanceof Error) return reason.message;
  if (typeof reason === "string") return reason;
  if (reason === undefined) return null;
  return String(reason);
}
