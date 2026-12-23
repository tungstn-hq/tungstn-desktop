import {
  type LocalTrack,
  type LocalTrackPublication,
  type RemoteTrackPublication,
  type TrackPublication,
  type VideoCodec,
  type Room,
  Track,
} from "livekit-client";

export function logVoiceDebug(
  message: string,
  details: Record<string, unknown>,
): void {
  if (!import.meta.env.DEV) return;
  console.info(message, details);
}

export function trackPublicationDebugDetails(publication: TrackPublication): {
  trackSid: string;
  source: Track.Source;
  kind: Track.Kind;
  trackName: string;
  mimeType: string | null;
  isMuted: boolean;
  isEnabled: boolean;
  isSubscribed: boolean;
  isEncrypted: boolean;
} {
  return {
    trackSid: publication.trackSid,
    source: publication.source,
    kind: publication.kind,
    trackName: publication.trackName,
    mimeType: publication.mimeType ?? null,
    isMuted: publication.isMuted,
    isEnabled: publication.isEnabled,
    isSubscribed: publication.isSubscribed,
    isEncrypted: publication.isEncrypted,
  };
}

export function remoteTrackPublicationDebugDetails(
  publication: RemoteTrackPublication,
): ReturnType<typeof trackPublicationDebugDetails> & {
  subscriptionStatus: string | null;
  permissionStatus: string | null;
} {
  return {
    ...trackPublicationDebugDetails(publication),
    subscriptionStatus: publication.subscriptionStatus ?? null,
    permissionStatus: publication.permissionStatus ?? null,
  };
}

export function localMediaTrackDebugDetails(track: LocalTrack): {
  id: string | null;
  mediaStreamID: string | null;
  source: Track.Source | null;
  kind: string | null;
  label: string | null;
  enabled: boolean | null;
  muted: boolean | null;
  readyState: MediaStreamTrackState | null;
} {
  const mediaStreamTrack = track.mediaStreamTrack;
  return {
    id: mediaStreamTrack?.id ?? null,
    mediaStreamID: track.mediaStreamID ?? null,
    source: track.source ?? null,
    kind: mediaStreamTrack?.kind ?? null,
    label: mediaStreamTrack?.label ?? null,
    enabled: mediaStreamTrack?.enabled ?? null,
    muted: mediaStreamTrack?.muted ?? null,
    readyState: mediaStreamTrack?.readyState ?? null,
  };
}

export function e2eeVideoCodecFromMimeType(
  mimeType: string | null | undefined,
): VideoCodec | null {
  const normalized = mimeType?.toLowerCase().split(";")[0]?.trim();
  switch (normalized) {
    case "video/vp8":
      return "vp8";
    case "video/vp9":
      return "vp9";
    case "video/av1":
      return "av1";
    case "video/h264":
      return "h264";
    case "video/h265":
    case "video/hevc":
      return "h265";
    default:
      return null;
  }
}

export function localPublicationDebugDetails(
  publication: LocalTrackPublication,
): {
  publication: ReturnType<typeof trackPublicationDebugDetails>;
  mediaTrack: ReturnType<typeof localMediaTrackDebugDetails> | null;
} {
  return {
    publication: trackPublicationDebugDetails(publication),
    mediaTrack: publication.track
      ? localMediaTrackDebugDetails(publication.track)
      : null,
  };
}

export function localAudioPublicationsDebugDetails(room: Room): Array<
  ReturnType<typeof localPublicationDebugDetails>
> {
  const publications = room.localParticipant.audioTrackPublications;
  if (!publications) return [];
  return Array.from(publications.values()).map(localPublicationDebugDetails);
}

export function hasPublishedScreenShareAudio(room: Room): boolean {
  return localAudioPublicationsDebugDetails(room).some(
    ({ publication }) => publication.source === Track.Source.ScreenShareAudio,
  );
}
