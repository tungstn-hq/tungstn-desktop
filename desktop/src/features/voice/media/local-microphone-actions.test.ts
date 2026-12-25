import { Track, type Room } from "livekit-client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceLocalMicrophoneActions } from "./local-microphone-actions";
import { VoiceLocalMicrophoneController } from "./local-microphone";
import type { VoiceJoinState, VoiceSession } from "../model/voice-types";
import {
  selectRemoteParticipantAudioPreference,
  useRemoteParticipantAudioPreferenceStore,
} from "../state/remote-participant-audio-preferences";

const notificationMocks = vi.hoisted(() => ({
  playCommonSoundEvent: vi.fn(async () => undefined),
}));

vi.mock("@/features/notifications", () => ({
  playCommonSoundEvent: notificationMocks.playCommonSoundEvent,
}));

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

function createHarness(
  session: VoiceSession = voiceSession(),
  initialState?: VoiceJoinState,
) {
  let joinState: VoiceJoinState = initialState ?? { status: "success", data: session };
  const microphone = new VoiceLocalMicrophoneController();
  const remoteAudioPublication = { setEnabled: vi.fn() };
  const setMicrophoneEnabled = vi.fn(async () => undefined);
  const room = {
    localParticipant: {
      setMicrophoneEnabled,
    },
    remoteParticipants: new Map([
      [
        "@alice:example.org:DEVICE",
        {
          audioTrackPublications: new Map([
            ["audio-1", remoteAudioPublication],
          ]),
        },
      ],
    ]),
  } as unknown as Room;
  const states: VoiceJoinState[] = [];
  const actions = new VoiceLocalMicrophoneActions({
    microphone,
    getRoom: () => room,
    getJoinState: () => joinState,
    setJoinState: (nextState) => {
      joinState = nextState;
      states.push(nextState);
    },
  });

  return {
    actions,
    get joinState() {
      return joinState;
    },
    microphone,
    remoteAudioPublication,
    room,
    setMicrophoneEnabled,
    states,
  };
}

function successData(state: VoiceJoinState): VoiceSession {
  expect(state.status).toBe("success");
  return state.status === "success" ? state.data : voiceSession();
}

describe("voice local microphone actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useRemoteParticipantAudioPreferenceStore.setState({
      preferencesByAccount: {},
      hasHydrated: true,
    });
  });

  it("mutes and unmutes the local microphone with sound feedback", async () => {
    const harness = createHarness();

    await harness.actions.setMuted(true);
    expect(harness.setMicrophoneEnabled).toHaveBeenLastCalledWith(false);
    expect(successData(harness.joinState)).toMatchObject({ isMuted: true });
    expect(notificationMocks.playCommonSoundEvent).toHaveBeenLastCalledWith(
      "mute-mic",
    );

    await harness.actions.setMuted(false);
    expect(harness.setMicrophoneEnabled).toHaveBeenLastCalledWith(true);
    expect(successData(harness.joinState)).toMatchObject({ isMuted: false });
    expect(notificationMocks.playCommonSoundEvent).toHaveBeenLastCalledWith(
      "unmute-mic",
    );
  });

  it("queues mute and deafen intent while transport is connecting", async () => {
    const harness = createHarness(voiceSession(), {
      status: "loading",
      attemptId: "attempt-1",
      clientId: "client-1",
      roomId: "!voice:example.org",
      startedAt: 10,
      manualMuted: false,
      isDeafened: false,
    });

    await harness.actions.setMuted(true);
    expect(harness.joinState).toMatchObject({
      status: "loading",
      manualMuted: true,
      isDeafened: false,
    });
    expect(harness.setMicrophoneEnabled).not.toHaveBeenCalled();

    await harness.actions.setDeafened(true);
    expect(harness.joinState).toMatchObject({
      status: "loading",
      manualMuted: true,
      isDeafened: true,
    });

    await harness.actions.setMuted(false);
    expect(harness.joinState).toMatchObject({
      status: "loading",
      manualMuted: false,
      isDeafened: false,
    });
  });

  it("deafens and undeafens local and remote audio", async () => {
    const harness = createHarness();
    useRemoteParticipantAudioPreferenceStore.getState().setVolumePercent(
      "client-1",
      "@alice:example.org",
      37,
    );
    useRemoteParticipantAudioPreferenceStore.getState().setMuted(
      "client-1",
      "@alice:example.org",
      true,
    );

    await harness.actions.setDeafened(true);
    expect(harness.setMicrophoneEnabled).toHaveBeenLastCalledWith(false);
    expect(harness.remoteAudioPublication.setEnabled).toHaveBeenLastCalledWith(
      false,
    );
    expect(successData(harness.joinState)).toMatchObject({
      isDeafened: true,
      isMuted: true,
    });
    expect(notificationMocks.playCommonSoundEvent).toHaveBeenLastCalledWith(
      "deafen-audio",
    );

    await harness.actions.setDeafened(false);
    expect(harness.setMicrophoneEnabled).toHaveBeenLastCalledWith(true);
    expect(harness.remoteAudioPublication.setEnabled).toHaveBeenLastCalledWith(
      true,
    );
    expect(successData(harness.joinState)).toMatchObject({
      isDeafened: false,
      isMuted: false,
    });
    expect(notificationMocks.playCommonSoundEvent).toHaveBeenLastCalledWith(
      "undeafen-audio",
    );
    expect(selectRemoteParticipantAudioPreference(
      useRemoteParticipantAudioPreferenceStore.getState(),
      "client-1",
      "@alice:example.org",
    )).toEqual({ volumePercent: 37, muted: true });
  });

  it("undeafens instead of only unmuting when unmute is requested while deafened", async () => {
    const harness = createHarness(
      voiceSession({ isDeafened: true, isMuted: true }),
    );
    harness.microphone.setManualMuted(true);

    await harness.actions.setMuted(false);

    expect(harness.setMicrophoneEnabled).toHaveBeenLastCalledWith(true);
    expect(harness.remoteAudioPublication.setEnabled).toHaveBeenLastCalledWith(
      true,
    );
    expect(successData(harness.joinState)).toMatchObject({
      isDeafened: false,
      isMuted: false,
    });
    expect(notificationMocks.playCommonSoundEvent).toHaveBeenLastCalledWith(
      "undeafen-audio",
    );
  });

  it("updates push-to-talk state and applies the microphone gate", async () => {
    const harness = createHarness();

    await harness.actions.setPushToTalkConfigured(true);
    expect(harness.setMicrophoneEnabled).toHaveBeenLastCalledWith(false);
    expect(successData(harness.joinState)).toMatchObject({
      isPushToTalkEnabled: true,
      isPushToTalkActive: false,
      isTransmitting: false,
    });

    await harness.actions.setPushToTalkActive(true);
    expect(harness.setMicrophoneEnabled).toHaveBeenLastCalledWith(true);
    expect(successData(harness.joinState)).toMatchObject({
      isPushToTalkEnabled: true,
      isPushToTalkActive: true,
      isTransmitting: true,
    });

    await harness.actions.setPushToTalkConfigured(false);
    expect(harness.setMicrophoneEnabled).toHaveBeenLastCalledWith(true);
    expect(successData(harness.joinState)).toMatchObject({
      isPushToTalkEnabled: false,
      isPushToTalkActive: false,
      isTransmitting: false,
    });
  });

  it("re-subscribes ScreenShareAudio on undeafen only when remote video is watched and unsubscribes it on deafen", async () => {
    let joinState: VoiceJoinState = {
      status: "success",
      data: voiceSession({ isDeafened: true, isMuted: true }),
    };
    const microphone = new VoiceLocalMicrophoneController();
    const watchedScreenAudio = {
      source: Track.Source.ScreenShareAudio,
      isSubscribed: false,
      setEnabled: vi.fn(),
      setSubscribed: vi.fn((subscribed: boolean) => {
        watchedScreenAudio.isSubscribed = subscribed;
      }),
    };
    const unwatchedScreenAudio = {
      source: Track.Source.ScreenShareAudio,
      isSubscribed: false,
      setEnabled: vi.fn(),
      setSubscribed: vi.fn((subscribed: boolean) => {
        unwatchedScreenAudio.isSubscribed = subscribed;
      }),
    };
    const room = {
      localParticipant: {
        setMicrophoneEnabled: vi.fn(async () => undefined),
      },
      remoteParticipants: new Map([
        [
          "@alice:example.org:DEVICE",
          {
            videoTrackPublications: new Map([
              [
                "TR_ALICE_SCREEN",
                {
                  source: Track.Source.ScreenShare,
                  isMuted: false,
                  isSubscribed: true,
                },
              ],
            ]),
            audioTrackPublications: new Map([
              ["TR_ALICE_AUDIO", watchedScreenAudio],
            ]),
          },
        ],
        [
          "@bob:example.org:DEVICE",
          {
            videoTrackPublications: new Map([
              [
                "TR_BOB_SCREEN",
                {
                  source: Track.Source.ScreenShare,
                  isMuted: false,
                  isSubscribed: false,
                },
              ],
            ]),
            audioTrackPublications: new Map([
              ["TR_BOB_AUDIO", unwatchedScreenAudio],
            ]),
          },
        ],
      ]),
    } as unknown as Room;

    const actions = new VoiceLocalMicrophoneActions({
      microphone,
      getRoom: () => room,
      getJoinState: () => joinState,
      setJoinState: (nextState) => {
        joinState = nextState;
      },
    });

    await actions.setDeafened(false);
    expect(watchedScreenAudio.setSubscribed).toHaveBeenCalledWith(true);
    expect(unwatchedScreenAudio.setSubscribed).not.toHaveBeenCalled();

    await actions.setDeafened(true);
    expect(watchedScreenAudio.setSubscribed).toHaveBeenLastCalledWith(false);
    expect(unwatchedScreenAudio.setSubscribed).not.toHaveBeenCalled();
  });
});
