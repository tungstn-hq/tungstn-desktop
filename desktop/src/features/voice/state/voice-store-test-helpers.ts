import { beforeEach, vi } from "vitest";
import type { RoomSummary, VoipJoinResult } from "@/core/types";
import {
  SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
  SYSTEM_DEFAULT_VIDEO_DEVICE_ID,
  setPreferredAudioInputDeviceId,
  setPreferredAudioOutputDeviceId,
  setPreferredVideoInputDeviceId,
} from "@/shared/audio-device-service";
import { useRoomStore as roomStore } from "@/stores/room-store";
import { profileCache } from "@/features/profile";
import { __resetCallLifecycleForTests } from "../calls/call-lifecycle";
import {
  __resetVoiceStoreRuntimeStateForTests,
  useVoiceStore as voiceStore,
} from "./voice-store";
import { useNativeMediaRuntimeStore } from "./native-media-runtime-store";
import { useRemoteParticipantAudioPreferenceStore } from "./remote-participant-audio-preferences";
import { useTrustedVoiceFocusStore } from "./trusted-voice-focus-store";

const bridgeMocks = vi.hoisted(() => ({
  resolveRoomVoiceFocus: vi.fn(),
  approveRoomVoiceSubscriberFocus: vi.fn(),
  joinRoomVoice: vi.fn(),
  leaveCall: vi.fn(),
  setRoomVoiceMicrophoneMuted: vi.fn(),
  setRoomVoiceMicrophoneTransmissionEnabled: vi.fn(),
  setRoomVoiceDeafened: vi.fn(),
  setRoomVoiceRemoteParticipantMuted: vi.fn(),
  setRoomVoiceRemoteCaptureAudioMuted: vi.fn(),
  setRoomVoiceRemoteVideoWatched: vi.fn(),
  getRoomVoiceConnectionStats: vi.fn(),
  switchRoomVoiceInputDevice: vi.fn(),
  switchRoomVoiceOutputDevice: vi.fn(),
  setRoomVoiceAudioProcessing: vi.fn(),
  getRoom: vi.fn(),
  getRoomMembers: vi.fn(),
  getUserProfile: vi.fn(),
  getRoomVoiceParticipants: vi.fn(),
  getPreference: vi.fn(),
  setPreference: vi.fn(),
  getDirectCallEligibility: vi.fn(),
  sendRtcCallNotification: vi.fn(),
  sendRtcCallDecline: vi.fn(),
}));

export function roomSummary(
  overrides: Partial<RoomSummary> = {},
): RoomSummary {
  return {
    client_id: "client-1",
    room_id: "!voice:example.org",
    display_name: "Voice Lounge",
    avatar_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade: {
      predecessor_room_id: null,
      successor_room_id: null,
      successor_reason: null,
    },
    room_type: "VoipRoom",
    membership: "Joined",
    is_encrypted: true,
    is_direct: false,
    invite_sender_id: null,
    can_invite: true,
    unread_count: 0,
    highlight_count: 0,
    last_event_timestamp: null,
    last_event_preview: null,
    push_rule: "Notify",
    member_count: 24,
    ...overrides,
  };
}

const notificationSoundMocks = vi.hoisted(() => ({
  playCommonSoundEvent: vi.fn(async () => undefined),
}));

const callSoundMocks = vi.hoisted(() => ({
  startOutgoingDialTone: vi.fn(async () => undefined),
  stopOutgoingDialTone: vi.fn(),
}));

vi.mock("@/core/bridge/preferences", () => ({
  getPreference: bridgeMocks.getPreference,
  setPreference: bridgeMocks.setPreference,
}));
vi.mock("@/core/bridge/profile", () => ({
  getUserProfile: bridgeMocks.getUserProfile,
}));
vi.mock("@/core/bridge/rooms", () => ({
  getRoom: bridgeMocks.getRoom,
  getRoomMembers: bridgeMocks.getRoomMembers,
  getRoomVoiceParticipants: bridgeMocks.getRoomVoiceParticipants,
}));
vi.mock("@/core/bridge/voip", () => ({
  getDirectCallEligibility: bridgeMocks.getDirectCallEligibility,
  resolveRoomVoiceFocus: bridgeMocks.resolveRoomVoiceFocus,
  approveRoomVoiceSubscriberFocus: bridgeMocks.approveRoomVoiceSubscriberFocus,
  joinRoomVoice: bridgeMocks.joinRoomVoice,
  leaveCall: bridgeMocks.leaveCall,
  setRoomVoiceMicrophoneMuted: bridgeMocks.setRoomVoiceMicrophoneMuted,
  setRoomVoiceMicrophoneTransmissionEnabled:
    bridgeMocks.setRoomVoiceMicrophoneTransmissionEnabled,
  setRoomVoiceDeafened: bridgeMocks.setRoomVoiceDeafened,
  setRoomVoiceRemoteParticipantMuted:
    bridgeMocks.setRoomVoiceRemoteParticipantMuted,
  setRoomVoiceRemoteCaptureAudioMuted:
    bridgeMocks.setRoomVoiceRemoteCaptureAudioMuted,
  setRoomVoiceRemoteVideoWatched:
    bridgeMocks.setRoomVoiceRemoteVideoWatched,
  getRoomVoiceConnectionStats: bridgeMocks.getRoomVoiceConnectionStats,
  switchRoomVoiceInputDevice: bridgeMocks.switchRoomVoiceInputDevice,
  switchRoomVoiceOutputDevice: bridgeMocks.switchRoomVoiceOutputDevice,
  setRoomVoiceAudioProcessing: bridgeMocks.setRoomVoiceAudioProcessing,
  sendRtcCallDecline: bridgeMocks.sendRtcCallDecline,
  sendRtcCallNotification: bridgeMocks.sendRtcCallNotification,
}));
vi.mock("@/features/notifications", () => notificationSoundMocks);
vi.mock("@/features/voice/calls/call-sounds", () => callSoundMocks);

export async function settleAsyncWork(iterations = 6): Promise<void> {
  for (let i = 0; i < iterations; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

export function nativeJoinResult(
  roomId = "!voice:example.org",
  sessionId = "session-1",
  overrides: Partial<VoipJoinResult> = {},
): VoipJoinResult {
  return {
    session_id: sessionId,
    call_member_event_id: "$member:example.org",
    livekit_server_url: "wss://livekit.example.org",
    e2ee_status: {
      client_id: "client-1",
      room_id: roomId,
      session_id: sessionId,
      enabled: false,
      has_setup: false,
      e2ee_required: false,
      verification_required: false,
      key_id: null,
      authority: null,
      key_index: 0,
      error_message: null,
    },
    media: {
      session_id: sessionId,
      generation: 1,
      revision: 1,
      lifecycle: "joined",
      audio: {
        input_device_id: null,
        output_device_id: null,
        processing: {
          echo_cancellation: true,
          noise_suppression: true,
          automatic_gain_control: true,
        },
        microphone_muted: false,
        deafened: false,
      },
      audio_devices: [],
      screen_share: null,
      participants: [
        {
          id: "local-participant",
          identity: "@me:example.org:DEVICE",
          name: "Me",
          local: true,
          state: "active",
          speaking: false,
          connection_quality: "excellent",
          encrypted: false,
          publications: [],
        },
      ],
    },
    ...overrides,
  };
}

export function mockVoiceMediaPreferences(
  values: Partial<Record<string, string | number | boolean>>,
): void {
  bridgeMocks.getPreference.mockImplementation(async (key: string) => {
    return key in values ? values[key] : null;
  });
}

export function mockSendableVideoCodecs(codecs: string[]): void {
  vi.stubGlobal("RTCRtpSender", {
    getCapabilities: () => ({
      codecs: codecs.map((codec) => ({
        mimeType: `video/${codec.toUpperCase()}`,
      })),
      headerExtensions: [],
    }),
  });
}

export function bundledH265VideoSdp(fmtp: string): string {
  return [
    "v=0",
    "o=- 1 2 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "a=group:BUNDLE 0",
    "m=video 9 UDP/TLS/RTP/SAVPF 49 50",
    "a=mid:0",
    "a=rtpmap:49 H265/90000",
    `a=fmtp:49 ${fmtp}`,
    "a=rtpmap:50 rtx/90000",
    "a=fmtp:50 apt=49",
    "",
  ].join("\r\n");
}

export function setupVoiceStoreTest(): void {
  beforeEach(() => {
    vi["useRealTimers"]();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    profileCache.reset();
    __resetCallLifecycleForTests();
    __resetVoiceStoreRuntimeStateForTests();
    bridgeMocks.resolveRoomVoiceFocus.mockResolvedValue({
      focus_origin: "https://livekit.example.org",
      focus_url: "https://livekit.example.org",
      own_focus_origin: "https://livekit.example.org",
      source: "own_homeserver",
      source_user_id: null,
      source_server_name: "example.org",
      requires_consent: false,
    });
    bridgeMocks.approveRoomVoiceSubscriberFocus.mockResolvedValue(undefined);
    bridgeMocks.leaveCall.mockResolvedValue(undefined);
    bridgeMocks.setRoomVoiceMicrophoneMuted.mockResolvedValue(undefined);
    bridgeMocks.setRoomVoiceMicrophoneTransmissionEnabled.mockResolvedValue(
      undefined,
    );
    bridgeMocks.setRoomVoiceDeafened.mockResolvedValue(undefined);
    bridgeMocks.setRoomVoiceRemoteParticipantMuted.mockResolvedValue(undefined);
    bridgeMocks.setRoomVoiceRemoteVideoWatched.mockResolvedValue(undefined);
    bridgeMocks.getRoomVoiceConnectionStats.mockResolvedValue({
      session_id: "session-1",
      latency_ms: null,
      packet_loss_percent: null,
    });
    bridgeMocks.switchRoomVoiceInputDevice.mockResolvedValue(undefined);
    bridgeMocks.switchRoomVoiceOutputDevice.mockResolvedValue(undefined);
    bridgeMocks.setRoomVoiceAudioProcessing.mockResolvedValue(undefined);
    bridgeMocks.getRoom.mockResolvedValue(null);
    bridgeMocks.getRoomMembers.mockResolvedValue([]);
    bridgeMocks.getUserProfile.mockResolvedValue(null);
    bridgeMocks.getRoomVoiceParticipants.mockResolvedValue([]);
    bridgeMocks.getPreference.mockResolvedValue(null);
    bridgeMocks.setPreference.mockResolvedValue(undefined);
    bridgeMocks.getDirectCallEligibility.mockResolvedValue({
      client_id: "client-1",
      room_id: "!voice:example.org",
      is_direct: false,
      direct_target_user_ids: [],
      joined_member_user_ids: [],
      eligible: false,
      ineligible_reason: "not_direct",
    });
    bridgeMocks.sendRtcCallNotification.mockResolvedValue(
      "$notification:example.org",
    );
    bridgeMocks.sendRtcCallDecline.mockResolvedValue(undefined);
    setPreferredAudioInputDeviceId(SYSTEM_DEFAULT_AUDIO_DEVICE_ID);
    setPreferredAudioOutputDeviceId(SYSTEM_DEFAULT_AUDIO_DEVICE_ID);
    setPreferredVideoInputDeviceId(SYSTEM_DEFAULT_VIDEO_DEVICE_ID);
    document.body.innerHTML = "";
    Reflect.deleteProperty(window, "electronAPI");

    voiceStore.setState({
      joinState: { status: "uninitialized" },
      pendingFocusConsent: null,
      voiceConnectionStats: null,
      outgoingCall: null,
      joinRoom: voiceStore.getState().joinRoom,
      approveExternalFocus: voiceStore.getState().approveExternalFocus,
      cancelExternalFocusConsent: voiceStore.getState().cancelExternalFocusConsent,
      leaveCall: voiceStore.getState().leaveCall,
      setMuted: voiceStore.getState().setMuted,
      setDeafened: voiceStore.getState().setDeafened,
      setCameraSharing: voiceStore.getState().setCameraSharing,
      setScreenSharing: voiceStore.getState().setScreenSharing,
      setPushToTalkConfigured:
        voiceStore.getState().setPushToTalkConfigured,
      setPushToTalkActive: voiceStore.getState().setPushToTalkActive,
      refreshVoiceConnectionStats:
        voiceStore.getState().refreshVoiceConnectionStats,
      applySessionEnded: voiceStore.getState().applySessionEnded,
      applyE2eeStatus: voiceStore.getState().applyE2eeStatus,
      applyMediaSnapshot: voiceStore.getState().applyMediaSnapshot,
      applyRoomVoiceParticipantsChanged:
        voiceStore.getState().applyRoomVoiceParticipantsChanged,
      applyExternalFocusConsentRequired:
        voiceStore.getState().applyExternalFocusConsentRequired,
      applyE2eeVerificationRequired:
        voiceStore.getState().applyE2eeVerificationRequired,
      applyE2eeError: voiceStore.getState().applyE2eeError,
      applyRtcCallDeclined: voiceStore.getState().applyRtcCallDeclined,
    });
    useNativeMediaRuntimeStore.setState({ activeSessionId: null, screenShare: null });
    useRemoteParticipantAudioPreferenceStore.setState({
      preferencesByAccount: {},
      capturePreferencesByAccount: {},
    });
    useTrustedVoiceFocusStore.setState({ originsByAccount: {} });
    void voiceStore.getState().setPushToTalkConfigured(false);
    roomStore.setState({
      rooms: [],
      activeRoomId: null,
      isLoading: false,
      reset: roomStore.getState().reset,
      fetchRooms: roomStore.getState().fetchRooms,
      setActiveRoom: roomStore.getState().setActiveRoom,
      sendMessage: roomStore.getState().sendMessage,
    });
  });
}

export {
  bridgeMocks,
  callSoundMocks,
  notificationSoundMocks,
};
