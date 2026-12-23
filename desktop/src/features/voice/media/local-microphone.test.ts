import { describe, expect, it, vi } from "vitest";
import {
  VoiceLocalMicrophoneController,
  applyLocalMicrophoneState,
} from "./local-microphone";
import type { VoiceSession } from "../model/voice-types";

function voiceSession(overrides: Partial<VoiceSession> = {}): VoiceSession {
  return {
    sessionId: "session-1",
    roomId: "!voice:example.org",
    clientId: "client-1",
    liveKitServerUrl: "wss://livekit.example.org",
    isMuted: false,
    isDeafened: false,
    isPushToTalkEnabled: false,
    isPushToTalkActive: false,
    isTransmitting: false,
    e2eeRequired: false,
    e2eeEnabled: false,
    e2eeSetup: false,
    e2eeKeyId: null,
    e2eeAuthority: null,
    e2eeVerificationRequired: false,
    e2eeError: null,
    participants: [],
    participantUserIds: {},
    activeSpeakers: [],
    participantMuteStates: {},
    isCameraSharing: false,
    isCameraSharingPending: false,
    isScreenSharing: false,
    isScreenSharingPending: false,
    mediaError: null,
    videoPublications: [],
    videoTracks: [],
    audioTracks: [],
    ...overrides,
  };
}

describe("voice local microphone state", () => {
  it("keeps the microphone enabled by default", () => {
    const controller = new VoiceLocalMicrophoneController();
    const session = controller.withLocalVoiceState(voiceSession());

    expect(session.isMuted).toBe(false);
    expect(session.isPushToTalkEnabled).toBe(false);
    expect(session.isPushToTalkActive).toBe(false);
    expect(session.isTransmitting).toBe(false);
    expect(controller.isMicrophoneEnabled(session)).toBe(true);
  });

  it("disables the microphone for manual mute and deafen", () => {
    const controller = new VoiceLocalMicrophoneController();

    expect(controller.setManualMuted(true)).toBe(true);
    const mutedSession = controller.withLocalVoiceState(voiceSession());
    expect(mutedSession.isMuted).toBe(true);
    expect(controller.isMicrophoneEnabled(mutedSession)).toBe(false);

    controller.clearManualMute();
    const deafenedSession = controller.withLocalVoiceState(
      voiceSession({ isDeafened: true }),
    );
    expect(deafenedSession.isMuted).toBe(true);
    expect(controller.isMicrophoneEnabled(deafenedSession)).toBe(false);
  });

  it("only transmits while push-to-talk is active", () => {
    const controller = new VoiceLocalMicrophoneController();

    expect(controller.setPushToTalkActive(true)).toBe(false);
    expect(controller.setPushToTalkConfigured(true)).toBe(true);

    const idleSession = controller.withLocalVoiceState(voiceSession());
    expect(idleSession.isPushToTalkEnabled).toBe(true);
    expect(idleSession.isPushToTalkActive).toBe(false);
    expect(idleSession.isTransmitting).toBe(false);
    expect(controller.isMicrophoneEnabled(idleSession)).toBe(false);
    expect(controller.microphoneTransmissionState()).toEqual({
      enabled: false,
      revision: 1,
    });

    expect(controller.setPushToTalkActive(true)).toBe(true);
    const activeSession = controller.withLocalVoiceState(voiceSession());
    expect(activeSession.isPushToTalkEnabled).toBe(true);
    expect(activeSession.isPushToTalkActive).toBe(true);
    expect(activeSession.isTransmitting).toBe(true);
    expect(controller.isMicrophoneEnabled(activeSession)).toBe(true);
    expect(controller.microphoneTransmissionState()).toEqual({
      enabled: true,
      revision: 2,
    });
  });

  it("respects manual mute while push-to-talk is active", () => {
    const controller = new VoiceLocalMicrophoneController();

    controller.setPushToTalkConfigured(true);
    controller.setPushToTalkActive(true);
    controller.setManualMuted(true);
    const session = controller.withLocalVoiceState(voiceSession());

    expect(session.isPushToTalkActive).toBe(true);
    expect(session.isTransmitting).toBe(false);
    expect(session.isMuted).toBe(true);
    expect(controller.isMicrophoneEnabled(session)).toBe(false);
  });

  it("clears transient mute and active push-to-talk session state", () => {
    const controller = new VoiceLocalMicrophoneController();

    controller.setPushToTalkConfigured(true);
    controller.setPushToTalkActive(true);
    controller.setManualMuted(true);
    controller.resetSessionState();
    const session = controller.withLocalVoiceState(voiceSession());

    expect(session.isMuted).toBe(false);
    expect(session.isPushToTalkEnabled).toBe(true);
    expect(session.isPushToTalkActive).toBe(false);
    expect(session.isTransmitting).toBe(false);
    expect(controller.microphoneTransmissionState()).toEqual({
      enabled: false,
      revision: 3,
    });
  });

  it("applies the derived microphone state to LiveKit", async () => {
    const controller = new VoiceLocalMicrophoneController();
    const setMicrophoneEnabled = vi.fn(async () => undefined);
    const room = {
      localParticipant: {
        setMicrophoneEnabled,
      },
    };

    controller.setManualMuted(true);
    await applyLocalMicrophoneState(
      room as never,
      controller,
      controller.withLocalVoiceState(voiceSession()),
    );

    expect(setMicrophoneEnabled).toHaveBeenCalledWith(false);
  });
});
