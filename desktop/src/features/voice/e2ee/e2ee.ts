import {
  Track,
  type RemoteParticipant,
  type RemoteTrackPublication,
  type Room,
} from "livekit-client";
import { participantHasWatchedCaptureVideo } from "../media/remote-video-watch";

const DEFAULT_PARTICIPANT_MEDIA_RECOVERY_DELAY_MS = 250;
const DEFAULT_PARTICIPANT_MEDIA_RECOVERY_MAX_ATTEMPTS = 4;

export function liveKitUserId(identity: string): string {
  return identity.split(":").slice(0, 2).join(":");
}

export function findLiveKitRemoteParticipant(
  room: Room | null | undefined,
  participantIdentity: string,
  participantIdentityHints: readonly string[] = [],
): RemoteParticipant | null {
  if (!room) return null;

  const candidates = Array.from(
    new Set([participantIdentity, ...participantIdentityHints]),
  );
  for (const candidate of candidates) {
    const exact =
      room.remoteParticipants.get(candidate) ??
      (room.getParticipantByIdentity(candidate) as
        | RemoteParticipant
        | undefined);
    if (exact) return exact;
  }

  for (const candidate of candidates) {
    const hintedUserId = liveKitUserId(candidate);
    for (const participant of room.remoteParticipants.values()) {
      if (
        participant.identity === candidate ||
        participant.identity.startsWith(`${hintedUserId}:`)
      ) {
        return participant;
      }
    }
  }

  return null;
}

export function resolveLiveKitParticipantIdentity(
  room: Room | null | undefined,
  hint: string,
  hints: readonly string[] = [],
): string {
  return findLiveKitRemoteParticipant(room, hint, hints)?.identity ?? hint;
}

type ParticipantMediaRecoveryTimer = ReturnType<typeof globalThis.setTimeout>;

interface VoiceParticipantMediaRecoveryOptions {
  recoveryDelayMs?: number;
  recoveryMaxAttempts?: number;
}

interface RecoverRemoteParticipantMediaOptions {
  room: Room | null | undefined;
  participantIdentity: string;
  sessionId: string | null;
  activeSessionId: string | null;
  attempt?: number;
  isDeafened?: boolean;
}

function remoteVideoSubscriptionKey(
  sessionId: string,
  participantIdentity: string,
  trackSid: string,
): string {
  return `${sessionId}:${participantIdentity}:${trackSid}`;
}

export class VoiceParticipantMediaRecovery {
  private readonly recoveryDelayMs: number;
  private readonly recoveryMaxAttempts: number;
  private readonly timers = new Map<string, ParticipantMediaRecoveryTimer>();
  private readonly manuallyUnwatchedRemoteVideoTracks = new Set<string>();

  constructor(options: VoiceParticipantMediaRecoveryOptions = {}) {
    this.recoveryDelayMs =
      options.recoveryDelayMs ?? DEFAULT_PARTICIPANT_MEDIA_RECOVERY_DELAY_MS;
    this.recoveryMaxAttempts =
      options.recoveryMaxAttempts ??
      DEFAULT_PARTICIPANT_MEDIA_RECOVERY_MAX_ATTEMPTS;
  }

  clear(): void {
    for (const timer of this.timers.values()) {
      globalThis.clearTimeout(timer);
    }
    this.timers.clear();
    this.manuallyUnwatchedRemoteVideoTracks.clear();
  }

  findRemoteVideoPublication(
    room: Room | null | undefined,
    participantIdentity: string,
    trackSid: string,
  ): {
    participant: RemoteParticipant;
    publication: RemoteTrackPublication;
  } | null {
    const participant = findLiveKitRemoteParticipant(room, participantIdentity);
    if (!participant) return null;
    const publication = participant.videoTrackPublications.get(trackSid);
    if (!publication) return null;
    return { participant, publication };
  }

  markRemoteVideoTrackWatched(
    sessionId: string,
    participantIdentity: string,
    trackSid: string,
  ): void {
    this.manuallyUnwatchedRemoteVideoTracks.delete(
      remoteVideoSubscriptionKey(sessionId, participantIdentity, trackSid),
    );
  }

  markRemoteVideoTrackUnwatched(
    sessionId: string,
    participantIdentity: string,
    trackSid: string,
  ): void {
    this.manuallyUnwatchedRemoteVideoTracks.add(
      remoteVideoSubscriptionKey(sessionId, participantIdentity, trackSid),
    );
  }

  recover({
    room,
    participantIdentity,
    sessionId,
    activeSessionId,
    attempt = 0,
    isDeafened = false,
  }: RecoverRemoteParticipantMediaOptions): void {
    if (!room || !sessionId || sessionId !== activeSessionId) return;
    const timerKey = `${sessionId}:${participantIdentity}`;

    const participant = findLiveKitRemoteParticipant(room, participantIdentity);
    if (!participant) {
      return;
    }

    const publications = [
      ...participant.audioTrackPublications.values(),
      ...participant.videoTrackPublications.values(),
    ].filter((publication) => publication.permissionStatus === "allowed");

    if (publications.length === 0) {
      if (attempt < this.recoveryMaxAttempts) {
        const previousTimer = this.timers.get(timerKey);
        if (previousTimer !== undefined) {
          globalThis.clearTimeout(previousTimer);
        }
        const timer = globalThis.setTimeout(() => {
          this.timers.delete(timerKey);
          this.recover({
            room,
            participantIdentity: participant.identity,
            sessionId,
            activeSessionId,
            attempt: attempt + 1,
            isDeafened,
          });
        }, this.recoveryDelayMs);
        this.timers.set(timerKey, timer);
      }
      return;
    }

    const resolvedTimerKey = `${sessionId}:${participant.identity}`;
    const previousTimer = this.timers.get(resolvedTimerKey);
    if (previousTimer !== undefined) {
      globalThis.clearTimeout(previousTimer);
      this.timers.delete(resolvedTimerKey);
    }

    const missingPublications = publications.filter((publication) => {
      if (publication.isSubscribed) return false;
      if (
        publication.kind === Track.Kind.Video &&
        this.manuallyUnwatchedRemoteVideoTracks.has(
          remoteVideoSubscriptionKey(
            sessionId,
            participant.identity,
            publication.trackSid,
          ),
        )
      ) {
        return false;
      }
      if (
        publication.kind === Track.Kind.Audio &&
        publication.source === Track.Source.ScreenShareAudio
      ) {
        if (isDeafened) {
          return false;
        }
        const hasWatchedVideo = participantHasWatchedCaptureVideo(
          participant,
          (videoPub) =>
            videoPub.isSubscribed
            && !this.manuallyUnwatchedRemoteVideoTracks.has(
              remoteVideoSubscriptionKey(
                sessionId,
                participant.identity,
                videoPub.trackSid,
              ),
            ),
        );
        if (!hasWatchedVideo) {
          return false;
        }
      }
      return true;
    });

    for (const publication of missingPublications) {
      publication.setSubscribed(true);
    }
  }
}
