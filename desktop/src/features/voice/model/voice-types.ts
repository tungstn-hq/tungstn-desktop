import type { Track } from "livekit-client";
import type {
  RtcCallIntent,
  VoipE2eeAuthority,
  VoipE2eeStatus,
  VoipFocusSource,
  VoipMediaSessionSnapshot,
} from "@/core/types";
import type { ScreenCaptureAudioMode } from "../media/screen-capture-platform";

export type AsyncData<T> =
  | { status: "uninitialized" }
  | { status: "loading"; clientId: string; roomId: string }
  | { status: "success"; data: T }
  | { status: "failure"; error: string };

export interface VoiceJoinAttemptContext {
  attemptId: string;
  clientId: string;
  roomId: string;
  startedAt: number;
}

/**
 * Room-voice join state. Unlike the generic async state used elsewhere, a
 * pending or failed join retains enough context to render and reconcile the
 * optimistic UI without guessing which room the operation belongs to.
 */
export type VoiceJoinState =
  | { status: "uninitialized" }
  | ({
      status: "loading";
      manualMuted: boolean;
      isDeafened: boolean;
    } & VoiceJoinAttemptContext)
  | {
      status: "success";
      data: VoiceSession;
      attemptId?: string;
      startedAt?: number;
    }
  | ({ status: "failure"; error: string; failedAt: number } &
      VoiceJoinAttemptContext);

export interface VoiceSession {
  sessionId: string;
  roomId: string;
  clientId: string;
  liveKitServerUrl: string;
  isMuted: boolean;
  isDeafened: boolean;
  isPushToTalkEnabled: boolean;
  isPushToTalkActive: boolean;
  isTransmitting: boolean;
  /** Browser microphone preparation continues independently after transport is usable. */
  microphoneState?: "starting" | "ready" | "unavailable";
  e2eeRequired: boolean;
  e2eeEnabled: boolean;
  e2eeSetup: boolean;
  e2eeKeyId: string | null;
  e2eeAuthority: VoipE2eeAuthority | null;
  e2eeVerificationRequired: boolean;
  e2eeError: string | null;
  participants: string[];
  participantUserIds: Record<string, string>;
  /** All known MatrixRTC participant identity hints -> user_id for this room session. */
  participantIdentityHints?: Record<string, string>;
  activeSpeakers: string[];
  participantMuteStates: Record<string, boolean>;
  isCameraSharing: boolean;
  isCameraSharingPending: boolean;
  isScreenSharing: boolean;
  isScreenSharingPending: boolean;
  mediaError: string | null;
  videoPublications: VoiceVideoPublication[];
  videoTracks: VoiceVideoTrack[];
  audioPublications?: VoiceAudioPublication[];
  audioTracks: VoiceAudioTrack[];
  /** Latest SDK-free state from the Rust-owned LiveKit session. */
  nativeMedia?: VoipMediaSessionSnapshot;
  /** Ordered list (most recently watched last) of `${roomId}:${participantIdentity}:${trackSid}` keys. */
  watchedVideoStreamKeys?: string[];
  /** Currently displayed stream key in the in-app PiP overlay. */
  activePipStreamKey?: string | null;
  /** Session-scoped focused participant user ID in VoiceRoomView. */
  focusedUserId?: string | null;
  /** Wall-clock timestamp (ms) when the local user finished connecting to this session. */
  joinedAtMs?: number;
}

export interface VoiceConnectionStatsSample {
  sessionId: string;
  latencyMs: number | null;
  packetLossPercent: number | null;
}

export interface OutgoingCallRing {
  clientId: string;
  roomId: string;
  notificationEventId: string;
  directTargetUserId: string;
  targetDisplayName: string;
  targetAvatarUrl: string | null;
  roomDisplayName: string | null;
  expiresAt: number;
}

export type VoiceVideoTrackSource =
  | Track.Source.Camera
  | Track.Source.ScreenShare;

interface VoiceVideoTrackBase {
  participantIdentity: string;
  trackSid: string;
  source: VoiceVideoTrackSource;
}

export interface BrowserVoiceVideoTrack extends VoiceVideoTrackBase {
  native?: false;
  track: Track<Track.Kind.Video>;
}

export interface NativeVoiceVideoTrack extends VoiceVideoTrackBase {
  /** Stable native frame-stream identity; unlike trackSid, this survives republishing. */
  frameSourceId: string;
  local: boolean;
  native: true;
  track?: never;
}

export type VoiceVideoTrack = BrowserVoiceVideoTrack | NativeVoiceVideoTrack;

export interface VoiceVideoPublication {
  participantIdentity: string;
  trackSid: string;
  source: VoiceVideoTrackSource;
}

export type VoiceAudioTrackSource =
  | Track.Source.Microphone
  | Track.Source.ScreenShareAudio
  | Track.Source.Camera;

export interface VoiceAudioPublication {
  participantIdentity: string;
  trackSid: string;
  source: VoiceAudioTrackSource;
}

export interface VoiceAudioTrack {
  participantIdentity: string;
  trackSid: string;
  source: VoiceAudioTrackSource;
  track: Track<Track.Kind.Audio>;
}

export type ScreenShareAudioMode = ScreenCaptureAudioMode;

export interface ScreenShareOptions {
  pickerAttemptId?: string;
  /** Dialog lifetime; never serialized over IPC. */
  signal?: AbortSignal;
  /** True when replacing an active stream inside the trusted Windows picker without pre-stopping. */
  replace?: boolean;
  /** Short-lived authority issued by the trusted native source catalog. */
  nativeSourceReference?: string;
  audioMode?: ScreenShareAudioMode;
  audioInputDeviceId?: string;
  applicationAudioStreamId?: string;
  displaySourceId?: string;
  displaySourceAppBundleId?: string | null;
  displaySourceFramerate?: number | null;
}

export interface PendingVoiceFocusConsent {
  kind: "join" | "subscriber";
  attemptId: string;
  sessionId?: string;
  clientId: string;
  roomId: string;
  focusOrigin: string;
  focusUrl: string;
  ownFocusOrigin: string | null;
  source: VoipFocusSource;
  sourceUserId: string | null;
  sourceServerName: string | null;
}

export interface ExternalFocusConsentRequest {
  client_id: string;
  room_id: string;
  session_id: string;
  focus_origin: string;
  own_focus_origin?: string | null;
  source_user_id: string;
  source_server_name: string;
}

export interface JoinVoiceRoomOptions {
  callIntent?: RtcCallIntent;
}

export interface VoiceState {
  joinState: VoiceJoinState;
  pendingFocusConsent: PendingVoiceFocusConsent | null;
  voiceConnectionStats: VoiceConnectionStatsSample | null;
  outgoingCall: OutgoingCallRing | null;
  joinRoom: (
    clientId: string,
    roomId: string,
    options?: JoinVoiceRoomOptions,
  ) => Promise<void>;
  approveExternalFocus: (trustPermanently: boolean) => void;
  cancelExternalFocusConsent: () => void;
  cancelJoin: () => Promise<void>;
  leaveCall: () => Promise<void>;
  setMuted: (muted: boolean) => Promise<void>;
  setDeafened: (deafened: boolean) => Promise<void>;
  setCameraSharing: (enabled: boolean) => Promise<void>;
  setScreenSharing: (
    enabled: boolean,
    options?: ScreenShareOptions,
  ) => Promise<void>;
  watchRemoteVideoTrack: (
    participantIdentity: string,
    trackSid: string,
  ) => Promise<void>;
  stopWatchingRemoteVideoTrack: (
    participantIdentity: string,
    trackSid: string,
  ) => Promise<void>;
  setFocusedUserId: (userId: string | null) => void;
  setActivePipStreamKey: (streamKey: string | null) => void;
  setPushToTalkConfigured: (configured: boolean) => Promise<void>;
  setPushToTalkActive: (active: boolean) => Promise<void>;
  refreshVoiceConnectionStats: () => Promise<void>;
  applySessionEnded: (sessionId: string) => void;
  applyE2eeStatus: (status: VoipE2eeStatus) => Promise<void>;
  applyMediaSnapshot: (snapshot: VoipMediaSessionSnapshot) => void;
  applyRoomVoiceParticipantsChanged: (clientId: string, roomId: string) => void;
  applyExternalFocusConsentRequired: (request: ExternalFocusConsentRequest) => void;
  applyE2eeVerificationRequired: (sessionId: string) => void;
  applyE2eeError: (sessionId: string, message: string) => void;
  applyRtcCallDeclined: (notificationEventId: string) => void;
}
