// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { vi } from "vitest";
import {
  MemberPresence,
  MemberRole,
  RoomType,
  type MemberInfo,
  type RoomSummary,
} from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { resetRoomPermissionsCache } from "@/features/permissions";
import {
  type VoiceVideoPublication,
  type VoiceSession,
  type VoiceVideoTrack,
  useVoiceStore,
} from "../state/voice-store";
import { useNativeMediaRuntimeStore } from "../state/native-media-runtime-store";
import {
  pickDefaultActivePipStreamKey,
  voiceVideoStreamKey,
} from "../model/watched-streams";
import { VoiceRoomView } from "./voice-room-view";

const hoistedMocks = vi.hoisted(() => ({
  bridgeMocks: {
    cancelKnockRequest: vi.fn(),
    getPreference: vi.fn(),
    getRoom: vi.fn(),
    getRoomMembers: vi.fn(),
    getRoomPermissions: vi.fn(),
    getRoomVoiceParticipants: vi.fn(),
    joinRoomByAddress: vi.fn(),
    knockRoomByAddress: vi.fn(),
    previewRoomByAddress: vi.fn(),
    setPreference: vi.fn(),
  },
  commandMocks: {
    handlers: new Map<string, ReturnType<typeof vi.fn>>(),
    leaveVoiceCall: vi.fn(),
  },
  voiceStoreMocks: {
    setScreenSharing: vi.fn(async () => undefined),
    stopWatchingRemoteVideoTrack: vi.fn<
      (participantIdentity: string, trackSid: string) => Promise<void>
    >(async () => undefined),
    watchRemoteVideoTrack: vi.fn<
      (participantIdentity: string, trackSid: string) => Promise<void>
    >(async () => undefined),
  },
}));

export const { bridgeMocks, commandMocks, voiceStoreMocks } = hoistedMocks;

vi.mock("@/core/bridge/preferences", () => ({
  getPreference: hoistedMocks.bridgeMocks.getPreference,
  setPreference: hoistedMocks.bridgeMocks.setPreference,
}));
vi.mock("@/core/bridge/rooms", () => ({
  cancelKnockRequest: hoistedMocks.bridgeMocks.cancelKnockRequest,
  getRoom: hoistedMocks.bridgeMocks.getRoom,
  getRoomMembers: hoistedMocks.bridgeMocks.getRoomMembers,
  getRoomPermissions: hoistedMocks.bridgeMocks.getRoomPermissions,
  getRoomVoiceParticipants: hoistedMocks.bridgeMocks.getRoomVoiceParticipants,
  joinRoomByAddress: hoistedMocks.bridgeMocks.joinRoomByAddress,
  knockRoomByAddress: hoistedMocks.bridgeMocks.knockRoomByAddress,
  previewRoomByAddress: hoistedMocks.bridgeMocks.previewRoomByAddress,
}));

vi.mock("@/core/commands/use-command", () => ({
  useCommandHandler: (id: string) => {
    if (id === "voice.leaveCall") return hoistedMocks.commandMocks.leaveVoiceCall;
    const existing = hoistedMocks.commandMocks.handlers.get(id);
    if (existing) return existing;
    const handler = vi.fn();
    hoistedMocks.commandMocks.handlers.set(id, handler);
    return handler;
  },
}));

vi.mock("./screen-share-dialog", () => ({
  ScreenShareDialog: ({ open }: { open: boolean }) => (
    open ? <div role="dialog">Screen share dialog</div> : null
  ),
}));

vi.mock("./video-stats-overlay", () => ({
  VideoStatsForNerdsOverlay: () => null,
}));

const members: MemberInfo[] = [
  {
    user_id: "@me:example.com",
    display_name: "Me",
    avatar_url: null,
    role: MemberRole.Member,
    presence: MemberPresence.Online,
    power_level: 0,
    is_creator: false,
  },
  {
    user_id: "@alice:example.com",
    display_name: "Alice",
    avatar_url: null,
    role: MemberRole.Member,
    presence: MemberPresence.Online,
    power_level: 0,
    is_creator: false,
  },
];

export interface VoiceRoomViewTestContext {
  container: HTMLDivElement;
  root: Root;
}

export const baseRoom = (overrides: Partial<RoomSummary>): RoomSummary => ({
  client_id: "client-1",
  room_id: "!voice:example.com",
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
  room_type: RoomType.VoipRoom,
  membership: "Joined",
  is_encrypted: false,
  is_direct: false,
  invite_sender_id: null,
  can_invite: true,
  unread_count: 0,
  highlight_count: 0,
  last_event_timestamp: 1,
  last_event_preview: null,
  push_rule: "Notify",
  member_count: 3,
  ...overrides,
});

export function makeVideoTrack(
  trackSid = "screen-track",
  source: VoiceVideoTrack["source"] = "screen_share" as VoiceVideoTrack["source"],
  participantIdentity = "@alice:example.com:ALICE_DEVICE",
): {
  attach: ReturnType<typeof vi.fn>;
  detach: ReturnType<typeof vi.fn>;
  value: VoiceVideoTrack;
} {
  const track = {
    attach: vi.fn(),
    detach: vi.fn(),
  };

  return {
    attach: track.attach,
    detach: track.detach,
    value: {
      native: false,
      participantIdentity,
      trackSid,
      source,
      track: track as unknown as NonNullable<VoiceVideoTrack["track"]>,
    },
  };
}

export function makeSession(
  roomId: string,
  videoTrack?: VoiceVideoTrack,
  subscribed = true,
): VoiceSession {
  const videoPublications: VoiceVideoPublication[] = videoTrack
    ? [{
      participantIdentity: videoTrack.participantIdentity,
      trackSid: videoTrack.trackSid,
      source: videoTrack.source,
    }]
    : [];

  return {
    sessionId: "session-1",
    roomId,
    clientId: "client-1",
    liveKitServerUrl: "wss://livekit.example.com",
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
    participants: [
      "@me:example.com:ME_DEVICE",
      "@alice:example.com:ALICE_DEVICE",
    ],
    participantUserIds: {},
    activeSpeakers: [],
    participantMuteStates: {},
    isCameraSharing: false,
    isCameraSharingPending: false,
    isScreenSharing: false,
    isScreenSharingPending: false,
    mediaError: null,
    videoPublications,
    videoTracks: videoTrack && subscribed ? [videoTrack] : [],
    audioTracks: [],
  };
}

export function setupVoiceRoomViewTest(): VoiceRoomViewTestContext {
  vi.clearAllMocks();
  resetRoomPermissionsCache();
  commandMocks.handlers.clear();
  bridgeMocks.cancelKnockRequest.mockResolvedValue(undefined);
  bridgeMocks.getPreference.mockResolvedValue(null);
  bridgeMocks.getRoom.mockResolvedValue(null);
  bridgeMocks.getRoomMembers.mockResolvedValue(members);
  bridgeMocks.joinRoomByAddress.mockResolvedValue("!replacement:example.com");
  bridgeMocks.knockRoomByAddress.mockResolvedValue("!replacement:example.com");
  bridgeMocks.previewRoomByAddress.mockResolvedValue({
    client_id: "client-1",
    room_id: "!replacement:example.com",
    address: "!replacement:example.com",
    display_name: "Voice Lounge",
    avatar_url: null,
    topic: null,
    room_type: RoomType.VoipRoom,
    is_direct: false,
    member_count: 2,
    membership: "Unknown",
    join_rule: "Restricted",
    join_rule_raw: "restricted",
    allowed_room_ids: ["!space:example.com"],
    can_join_restricted: true,
  });
  bridgeMocks.getRoomPermissions.mockResolvedValue({
    can_send_message: true,
    can_edit_name: false,
    can_edit_avatar: false,
    can_edit_topic: false,
    can_kick: false,
    can_ban: false,
    can_invite: true,
    can_change_roles: false,
    can_enable_e2ee: false,
    can_change_visibility: false,
    can_redact_others: false,
    can_edit_emoticons: false,
    can_edit_children: false,
    can_upgrade_room: false,
    can_join_voice: true,
  });
  bridgeMocks.getRoomVoiceParticipants.mockResolvedValue([]);
  bridgeMocks.setPreference.mockResolvedValue(undefined);

  Object.defineProperty(HTMLMediaElement.prototype, "play", {
    configurable: true,
    value: vi.fn(() => Promise.resolve()),
  });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  voiceStoreMocks.watchRemoteVideoTrack.mockImplementation(
    async (participantIdentity: string, trackSid: string) => {
      const state = useVoiceStore.getState().joinState;
      if (state.status !== "success") return;
      const key = voiceVideoStreamKey(state.data.roomId, {
        participantIdentity,
        trackSid,
      });
      const existing = state.data.watchedVideoStreamKeys ?? [];
      useVoiceStore.setState({
        joinState: {
          ...state,
          data: {
            ...state.data,
            watchedVideoStreamKeys: [
              ...existing.filter((entry) => entry !== key),
              key,
            ],
            activePipStreamKey: key,
          },
        },
      });
    },
  );

  voiceStoreMocks.stopWatchingRemoteVideoTrack.mockImplementation(
    async (participantIdentity: string, trackSid: string) => {
      const state = useVoiceStore.getState().joinState;
      if (state.status !== "success") return;
      const key = voiceVideoStreamKey(state.data.roomId, {
        participantIdentity,
        trackSid,
      });
      const nextKeys = (state.data.watchedVideoStreamKeys ?? []).filter(
        (entry) => entry !== key,
      );
      const nextPip =
        (state.data.activePipStreamKey ?? null) === key
          ? pickDefaultActivePipStreamKey(
            state.data.roomId,
            nextKeys,
            state.data.videoPublications,
          )
          : (state.data.activePipStreamKey ?? null);
      useVoiceStore.setState({
        joinState: {
          ...state,
          data: {
            ...state.data,
            watchedVideoStreamKeys: nextKeys,
            activePipStreamKey: nextPip,
          },
        },
      });
    },
  );

  useVoiceStore.setState({
    setScreenSharing: voiceStoreMocks.setScreenSharing,
    stopWatchingRemoteVideoTrack: voiceStoreMocks.stopWatchingRemoteVideoTrack,
    watchRemoteVideoTrack: voiceStoreMocks.watchRemoteVideoTrack,
  });

  useClientStore.setState({
    myProfile: {
      user_id: "@me:example.com",
      device_id: "ME_DEVICE",
      display_name: "Me",
      avatar_url: null,
      profile_status: null,
      profile_bio: null,
      username_style: null,
      username_style_state: "absent",
      banner_url: null,
      member_card_background: null,
      member_card_background_state: "absent",
    },
  });

  return { container, root };
}

export async function teardownVoiceRoomViewTest(
  context: VoiceRoomViewTestContext,
): Promise<void> {
  await act(async () => {
    context.root.unmount();
  });
  context.container.remove();
  useRoomStore.setState({
    rooms: [],
    activeRoomId: null,
    isLoading: false,
  });
  useVoiceStore.setState({ joinState: { status: "uninitialized" } });
  useNativeMediaRuntimeStore.getState().clearSession();
  useClientStore.setState({ activeClientId: null, myProfile: null });
  resetRoomPermissionsCache();
}

export async function renderVoiceRoomView(
  context: VoiceRoomViewTestContext,
  roomId: string,
  wrap: (node: React.ReactElement) => React.ReactElement = (node) => node,
  chatContent?: React.ReactNode,
) {
  await act(async () => {
    context.root.render(wrap(createElement(VoiceRoomView, { roomId, chatContent })));
  });
}

export function findWatchStreamButton(container: HTMLElement): HTMLButtonElement | null {
  return Array.from(container.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("Watch Stream"),
  ) ?? null;
}

export function findStopWatchingButtons(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>('button[aria-label="Stop watching"]'),
  );
}
