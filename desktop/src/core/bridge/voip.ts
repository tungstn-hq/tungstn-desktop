import { commands } from "../../generated/bindings";
import type {
  DirectCallEligibility,
  RtcCallIntent,
  VoipAudioDeviceInfo,
  VoipAudioProcessingConfig,
  VoipAudioSessionConfig,
  VoipE2eeStatus,
  VoipFocusResolution,
  VoipJoinResult,
  VoipScreenShareCapabilities,
  VoipScreenShareConfig,
  VoipVideoStreamStats,
  VoipVoiceConnectionStats,
} from "../types";
import { unwrap } from "./common";

/** Inspect the target LiveKit focus before minting or sending an OpenID token. */
export async function resolveRoomVoiceFocus(
  clientId: string,
  roomId: string,
): Promise<VoipFocusResolution> {
  return unwrap(await commands.resolveRoomVoiceFocus(clientId, roomId));
}

/** Approve an external SFU origin for subscribe-only multi-SFU connections in an active session. */
export async function approveRoomVoiceSubscriberFocus(
  sessionId: string,
  approvedFocusOrigin: string,
): Promise<void> {
  unwrap(
    await commands.approveRoomVoiceSubscriberFocus(
      sessionId,
      approvedFocusOrigin,
    ),
  );
}

/** Atomically join MatrixRTC and the Rust-owned native LiveKit session. */
export async function joinRoomVoice(
  clientId: string,
  roomId: string,
  audio: VoipAudioSessionConfig,
  microphoneTransmissionEnabled: boolean,
  microphoneTransmissionRevision: number,
  approvedFocusOrigin: string | null = null,
  mutedRemoteUserIds: string[] = [],
  mutedRemoteCaptureAudioUserIds: string[] = [],
  callIntent: RtcCallIntent | null = null,
): Promise<VoipJoinResult> {
  return unwrap(
    await commands.joinRoomVoice(
      clientId,
      roomId,
      audio,
      microphoneTransmissionEnabled,
      microphoneTransmissionRevision,
      approvedFocusOrigin,
      mutedRemoteUserIds,
      mutedRemoteCaptureAudioUserIds,
      callIntent,
    ),
  );
}

/** Tear down native media and MatrixRTC membership for a session. */
export async function leaveCall(sessionId: string): Promise<void> {
  unwrap(await commands.leaveCall(sessionId));
}

export async function getNativeVoiceAudioDevices(): Promise<
  VoipAudioDeviceInfo[]
> {
  return unwrap(await commands.getNativeVoiceAudioDevices());
}

export async function setRoomVoiceMicrophoneMuted(
  sessionId: string,
  muted: boolean,
): Promise<void> {
  unwrap(await commands.setRoomVoiceMicrophoneMuted(sessionId, muted));
}

export async function setRoomVoiceMicrophoneTransmissionEnabled(
  sessionId: string,
  enabled: boolean,
  revision: number,
): Promise<void> {
  unwrap(
    await commands.setRoomVoiceMicrophoneTransmissionEnabled(
      sessionId,
      enabled,
      revision,
    ),
  );
}

export async function setRoomVoiceDeafened(
  sessionId: string,
  deafened: boolean,
): Promise<void> {
  unwrap(await commands.setRoomVoiceDeafened(sessionId, deafened));
}

export async function setRoomVoiceRemoteParticipantMuted(
  sessionId: string,
  userId: string,
  muted: boolean,
): Promise<void> {
  unwrap(
    await commands.setRoomVoiceRemoteParticipantMuted(sessionId, userId, muted),
  );
}

export async function setRoomVoiceRemoteCaptureAudioMuted(
  sessionId: string,
  userId: string,
  muted: boolean,
): Promise<void> {
  unwrap(
    await commands.setRoomVoiceRemoteCaptureAudioMuted(sessionId, userId, muted),
  );
}

export async function setRoomVoiceRemoteVideoWatched(
  sessionId: string,
  participantIdentity: string,
  trackSid: string,
  watched: boolean,
): Promise<void> {
  unwrap(
    await commands.setRoomVoiceRemoteVideoWatched(
      sessionId,
      participantIdentity,
      trackSid,
      watched,
    ),
  );
}

export async function getRoomVoiceVideoStats(
  sessionId: string,
  participantIdentity: string,
  trackSid: string,
): Promise<VoipVideoStreamStats | null> {
  return unwrap(
    await commands.getRoomVoiceVideoStats(
      sessionId,
      participantIdentity,
      trackSid,
    ),
  );
}

export async function getRoomVoiceConnectionStats(
  sessionId: string,
): Promise<VoipVoiceConnectionStats> {
  return unwrap(await commands.getRoomVoiceConnectionStats(sessionId));
}

export async function switchRoomVoiceInputDevice(
  sessionId: string,
  deviceId: string | null,
): Promise<void> {
  unwrap(await commands.switchRoomVoiceInputDevice(sessionId, deviceId));
}

export async function switchRoomVoiceOutputDevice(
  sessionId: string,
  deviceId: string | null,
): Promise<void> {
  unwrap(await commands.switchRoomVoiceOutputDevice(sessionId, deviceId));
}

export async function setRoomVoiceAudioProcessing(
  sessionId: string,
  config: VoipAudioProcessingConfig,
): Promise<void> {
  unwrap(await commands.setRoomVoiceAudioProcessing(sessionId, config));
}

export async function startRoomVoiceScreenShare(
  sessionId: string,
  config: VoipScreenShareConfig,
): Promise<void> {
  unwrap(await commands.startRoomVoiceScreenShare(sessionId, config));
}

export async function stopRoomVoiceScreenShare(
  sessionId: string,
): Promise<void> {
  unwrap(await commands.stopRoomVoiceScreenShare(sessionId));
}

export async function setRoomVoiceScreenSharePreviewEnabled(
  sessionId: string,
  enabled: boolean,
): Promise<void> {
  unwrap(await commands.setRoomVoiceScreenSharePreviewEnabled(sessionId, enabled));
}

export async function getNativeScreenShareCapabilities(): Promise<VoipScreenShareCapabilities> {
  return unwrap(await commands.getNativeScreenShareCapabilities());
}

export async function getRoomVoiceE2eeStatus(
  clientId: string,
  roomId: string,
): Promise<VoipE2eeStatus> {
  return unwrap(await commands.getRoomVoiceE2eeStatus(clientId, roomId));
}

export async function getDirectCallEligibility(
  clientId: string,
  roomId: string,
): Promise<DirectCallEligibility> {
  return unwrap(await commands.getDirectCallEligibility(clientId, roomId));
}

/** Send m.rtc.notification to ring the direct MatrixRTC target. */
export async function sendRtcCallNotification(
  clientId: string,
  roomId: string,
  directTargetUserId: string,
  callIntent: RtcCallIntent,
  callMemberEventId: string,
  lifetimeMs: number,
): Promise<string> {
  return unwrap(
    await commands.sendRtcCallNotification(
      clientId,
      roomId,
      directTargetUserId,
      callIntent,
      callMemberEventId,
      lifetimeMs,
    ),
  );
}

/** Send m.rtc.decline for a previously received MatrixRTC call notification. */
export async function sendRtcCallDecline(
  clientId: string,
  roomId: string,
  notificationEventId: string,
): Promise<void> {
  unwrap(
    await commands.sendRtcCallDecline(clientId, roomId, notificationEventId),
  );
}
