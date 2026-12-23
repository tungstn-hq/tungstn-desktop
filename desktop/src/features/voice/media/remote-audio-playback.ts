import type {
  Participant,
  RemoteTrack,
  RemoteTrackPublication,
} from "livekit-client";
import { Track } from "livekit-client";
import { applyAudioOutputDeviceToMediaElement } from "@/shared/audio-device-service";
import type { ParticipantUserIdMap } from "@/shared/matrix-participant-identity";
import {
  remoteParticipantVolumeToMediaVolume,
  selectRemoteParticipantAudioPreference,
  selectRemoteParticipantCaptureAudioPreference,
  useRemoteParticipantAudioPreferenceStore,
} from "../state/remote-participant-audio-preferences";
import { isCaptureAudioSource } from "../model/voice-participant-status";
import {
  logVoiceDebug,
  remoteTrackPublicationDebugDetails,
} from "../model/voice-debug";
import { getVoiceErrorMessage } from "../model/voice-errors";

interface RemoteAudioPlaybackEntry {
  element: HTMLMediaElement;
  participantIdentity: string;
  trackSid: string;
  source: Track.Source;
}

interface RemoteAudioPlaybackContext {
  clientId: string;
  participantUserIds: ParticipantUserIdMap;
}

const remoteAudioElements = new Map<string, RemoteAudioPlaybackEntry>();
let playbackContext: RemoteAudioPlaybackContext | null = null;

function audioElementKey(participantIdentity: string, trackSid: string): string {
  return `${participantIdentity}:${trackSid}`;
}

function applyPreferenceToElement(
  element: HTMLMediaElement,
  clientId: string,
  userId: string,
  source: Track.Source,
): void {
  const storeState = useRemoteParticipantAudioPreferenceStore.getState();
  const preference = isCaptureAudioSource(source)
    ? selectRemoteParticipantCaptureAudioPreference(storeState, clientId, userId)
    : selectRemoteParticipantAudioPreference(storeState, clientId, userId);
  element.volume = remoteParticipantVolumeToMediaVolume(preference.volumePercent);
  element.muted = preference.muted;
}

function userIdForIdentity(participantIdentity: string): string | null {
  if (!playbackContext) return null;
  return playbackContext.participantUserIds[participantIdentity] ?? null;
}

export function setRemoteAudioPlaybackContext(
  clientId: string,
  participantUserIds: ParticipantUserIdMap,
): void {
  playbackContext = { clientId, participantUserIds: { ...participantUserIds } };
  reapplyRemoteAudioPreferences();
}

export function reapplyRemoteAudioPreferences(): void {
  if (!playbackContext) return;
  for (const entry of remoteAudioElements.values()) {
    const userId = userIdForIdentity(entry.participantIdentity);
    if (userId) {
      applyPreferenceToElement(
        entry.element,
        playbackContext.clientId,
        userId,
        entry.source,
      );
    }
  }
}

export function applyRemoteParticipantAudioPreference(
  clientId: string,
  userId: string,
  participantIdentities: readonly string[],
): void {
  const identities = new Set(participantIdentities);
  for (const entry of remoteAudioElements.values()) {
    const mappedUserId = userIdForIdentity(entry.participantIdentity);
    if (
      playbackContext?.clientId === clientId
      && (mappedUserId === userId || identities.has(entry.participantIdentity))
    ) {
      applyPreferenceToElement(entry.element, clientId, userId, entry.source);
    }
  }
}

export function releaseRemoteAudioElements(): void {
  for (const { element } of remoteAudioElements.values()) {
    element.pause();
    element.srcObject = null;
    element.remove();
  }
  remoteAudioElements.clear();
  playbackContext = null;
}

export async function applyRemoteAudioOutputDeviceToElements(
  deviceId: string,
): Promise<unknown[]> {
  const errors: unknown[] = [];
  await Promise.all(
    Array.from(remoteAudioElements.values()).map(({ element }) =>
      applyAudioOutputDeviceToMediaElement(element, deviceId).catch((error) => {
        errors.push(error);
        return false;
      }),
    ),
  );
  return errors;
}

export function attachRemoteAudioTrack(
  track: RemoteTrack,
  publication: RemoteTrackPublication,
  participant: Participant,
): void {
  if (track.kind !== Track.Kind.Audio) return;
  const key = audioElementKey(participant.identity, publication.trackSid);
  if (remoteAudioElements.has(key)) {
    logVoiceDebug("[voice] remote-audio:attach:skip-existing", {
      participantIdentity: participant.identity,
      publication: remoteTrackPublicationDebugDetails(publication),
    });
    return;
  }

  const element = track.attach() as HTMLAudioElement;
  const userId = userIdForIdentity(participant.identity);
  if (playbackContext && userId) {
    applyPreferenceToElement(element, playbackContext.clientId, userId, publication.source);
  }
  element.autoplay = true;
  element.setAttribute("playsinline", "true");
  element.dataset.voiceParticipant = participant.identity;
  element.dataset.voiceTrackSid = publication.trackSid;
  element.style.display = "none";
  document.body.appendChild(element);
  remoteAudioElements.set(key, {
    element,
    participantIdentity: participant.identity,
    trackSid: publication.trackSid,
    source: publication.source,
  });

  logVoiceDebug("[voice] remote-audio:attached", {
    participantIdentity: participant.identity,
    publication: remoteTrackPublicationDebugDetails(publication),
    audioElement: {
      autoplay: element.autoplay,
      muted: element.muted,
      paused: element.paused,
      readyState: element.readyState,
      sinkId: "sinkId" in element && typeof element.sinkId === "string" ? element.sinkId : null,
    },
  });

  void applyAudioOutputDeviceToMediaElement(element)
    .then((applied) => {
      logVoiceDebug("[voice] remote-audio:output-device", {
        participantIdentity: participant.identity,
        publication: remoteTrackPublicationDebugDetails(publication),
        applied,
        sinkId: "sinkId" in element && typeof element.sinkId === "string" ? element.sinkId : null,
      });
    })
    .catch((error) => {
      logVoiceDebug("[voice] remote-audio:output-device:failure", {
        participantIdentity: participant.identity,
        publication: remoteTrackPublicationDebugDetails(publication),
        error: getVoiceErrorMessage(error),
      });
    })
    .finally(() => {
      void element.play().then(() => {
        logVoiceDebug("[voice] remote-audio:play", {
          participantIdentity: participant.identity,
          publication: remoteTrackPublicationDebugDetails(publication),
          paused: element.paused,
          readyState: element.readyState,
        });
      }).catch((error) => {
        logVoiceDebug("[voice] remote-audio:play:failure", {
          participantIdentity: participant.identity,
          publication: remoteTrackPublicationDebugDetails(publication),
          error: getVoiceErrorMessage(error),
        });
      });
    });
}

export function detachRemoteAudioTrack(
  publication: RemoteTrackPublication,
  participant: Participant,
): void {
  const key = audioElementKey(participant.identity, publication.trackSid);
  const entry = remoteAudioElements.get(key);
  if (!entry) return;
  publication.track?.detach(entry.element);
  entry.element.pause();
  entry.element.srcObject = null;
  entry.element.remove();
  remoteAudioElements.delete(key);
}

useRemoteParticipantAudioPreferenceStore.subscribe((state, previousState) => {
  if (
    state.preferencesByAccount !== previousState.preferencesByAccount
    || state.capturePreferencesByAccount !== previousState.capturePreferencesByAccount
    || state.hasHydrated !== previousState.hasHydrated
  ) {
    reapplyRemoteAudioPreferences();
  }
});
