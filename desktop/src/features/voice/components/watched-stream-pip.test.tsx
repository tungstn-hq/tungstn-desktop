// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Track } from "livekit-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemberPresence,
  MemberRole,
  RoomType,
  type MemberInfo,
  type RoomSummary,
} from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { voiceVideoStreamKey } from "../model/watched-streams";
import {
  selectRemoteParticipantCaptureAudioPreference,
  useRemoteParticipantAudioPreferenceStore,
} from "../state/remote-participant-audio-preferences";
import {
  useVoiceStore,
  type VoiceSession,
  type VoiceVideoTrack,
} from "../state/voice-store";
import {
  PIP_CORNER_STORAGE_KEY,
  WatchedStreamPip,
  type WatchedStreamPipProps,
} from "./watched-stream-pip";

const bridgeMocks = vi.hoisted(() => ({
  getRoomMembers: vi.fn(),
  getPreference: vi.fn(),
}));

const audioPlaybackMocks = vi.hoisted(() => ({
  applyRemoteParticipantAudioPreference: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
  getRoomMembers: bridgeMocks.getRoomMembers,
}));

vi.mock("@/core/bridge/preferences", () => ({
  getPreference: bridgeMocks.getPreference,
}));

vi.mock("../media/remote-audio-playback", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../media/remote-audio-playback")>();
  return {
    ...actual,
    applyRemoteParticipantAudioPreference:
      audioPlaybackMocks.applyRemoteParticipantAudioPreference,
  };
});

vi.mock("./participant-video", () => ({
  ParticipantVideo: ({
    track,
    compact,
  }: {
    track: VoiceVideoTrack;
    compact?: boolean;
  }) => (
    <div
      data-slot="mock-participant-video"
      data-track-sid={track.trackSid}
      data-compact={String(Boolean(compact))}
    />
  ),
}));

const VOICE_ROOM_ID = "!voice:example.com";
const TEXT_ROOM_ID = "!text:example.com";
const OTHER_VOICE_ROOM_ID = "!other-voice:example.com";
const ALICE_IDENTITY = "@alice:example.com:ALICE_DEVICE";
const BOB_IDENTITY = "@bob:example.com:BOB_DEVICE";
const ME_IDENTITY = "@me:example.com:ME_DEVICE";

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
  {
    user_id: "@bob:example.com",
    display_name: "Bob",
    avatar_url: null,
    role: MemberRole.Member,
    presence: MemberPresence.Online,
    power_level: 0,
    is_creator: false,
  },
];

const voiceRoomSummary: RoomSummary = {
  client_id: "client-1",
  room_id: VOICE_ROOM_ID,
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
  is_encrypted: true,
  is_direct: false,
  invite_sender_id: null,
  can_invite: true,
  unread_count: 0,
  highlight_count: 0,
  last_event_timestamp: 1,
  last_event_preview: null,
  push_rule: "Notify",
  member_count: 5,
};

function makeBrowserVideoTrack(
  participantIdentity: string,
  trackSid: string,
  source: VoiceVideoTrack["source"] = Track.Source.ScreenShare,
): VoiceVideoTrack {
  return {
    native: false,
    participantIdentity,
    trackSid,
    source,
    track: {
      attach: vi.fn(),
      detach: vi.fn(),
    } as unknown as NonNullable<Extract<VoiceVideoTrack, { native?: false }>["track"]>,
  };
}

function makeSession(overrides: Partial<VoiceSession> = {}): VoiceSession {
  const screenTrack = makeBrowserVideoTrack(
    ALICE_IDENTITY,
    "TR_ALICE_SCREEN",
    Track.Source.ScreenShare,
  );
  const screenKey = voiceVideoStreamKey(VOICE_ROOM_ID, {
    participantIdentity: ALICE_IDENTITY,
    trackSid: "TR_ALICE_SCREEN",
  });
  return {
    sessionId: "session-1",
    roomId: VOICE_ROOM_ID,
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
    participants: [ME_IDENTITY, ALICE_IDENTITY],
    participantUserIds: {
      [ME_IDENTITY]: "@me:example.com",
      [ALICE_IDENTITY]: "@alice:example.com",
      [BOB_IDENTITY]: "@bob:example.com",
    },
    activeSpeakers: [],
    participantMuteStates: {},
    isCameraSharing: false,
    isCameraSharingPending: false,
    isScreenSharing: false,
    isScreenSharingPending: false,
    mediaError: null,
    videoPublications: [
      {
        participantIdentity: ALICE_IDENTITY,
        trackSid: "TR_ALICE_SCREEN",
        source: Track.Source.ScreenShare,
      },
    ],
    videoTracks: [screenTrack],
    audioPublications: [
      {
        participantIdentity: ALICE_IDENTITY,
        trackSid: "TR_ALICE_AUDIO",
        source: Track.Source.ScreenShareAudio,
      },
    ],
    audioTracks: [],
    watchedVideoStreamKeys: [screenKey],
    activePipStreamKey: screenKey,
    focusedUserId: null,
    ...overrides,
  };
}

describe("WatchedStreamPip", () => {
  let container: HTMLDivElement;
  let root: Root;
  let stopWatchingSpy: ReturnType<
    typeof vi.fn<(participantIdentity: string, trackSid: string) => Promise<void>>
  >;
  let originalStopWatching: ReturnType<typeof useVoiceStore.getState>["stopWatchingRemoteVideoTrack"];

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.removeItem(PIP_CORNER_STORAGE_KEY);
    bridgeMocks.getRoomMembers.mockResolvedValue(members);
    bridgeMocks.getPreference.mockResolvedValue(null);
    useRemoteParticipantAudioPreferenceStore.setState({
      preferencesByAccount: {},
      capturePreferencesByAccount: {},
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
    useRoomStore.setState({
      rooms: [voiceRoomSummary],
      activeRoomId: TEXT_ROOM_ID,
    });

    originalStopWatching = useVoiceStore.getState().stopWatchingRemoteVideoTrack;
    stopWatchingSpy = vi.fn(async (participantIdentity: string, trackSid: string) => {
      const state = useVoiceStore.getState().joinState;
      if (state.status !== "success") return;
      const key = voiceVideoStreamKey(state.data.roomId, {
        participantIdentity,
        trackSid,
      });
      const nextKeys = (state.data.watchedVideoStreamKeys ?? []).filter(
        (entry) => entry !== key,
      );
      useVoiceStore.setState({
        joinState: {
          ...state,
          data: {
            ...state.data,
            watchedVideoStreamKeys: nextKeys,
            activePipStreamKey: nextKeys[nextKeys.length - 1] ?? null,
          },
        },
      });
    });
    useVoiceStore.setState({
      joinState: { status: "success", data: makeSession() },
      stopWatchingRemoteVideoTrack: stopWatchingSpy,
    });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    useVoiceStore.setState({
      joinState: { status: "uninitialized" },
      stopWatchingRemoteVideoTrack: originalStopWatching,
    });
    useRoomStore.setState({ rooms: [], activeRoomId: null });
    useClientStore.setState({ myProfile: null });
    window.localStorage.removeItem(PIP_CORNER_STORAGE_KEY);
  });

  async function renderPip(overrides: Partial<WatchedStreamPipProps> = {}) {
    const props: WatchedStreamPipProps = {
      activeRoomId: TEXT_ROOM_ID,
      presentedVoiceRoomId: null,
      hideWorkspaceBehindSettings: false,
      onReturnToRoom: vi.fn(),
      ...overrides,
    };
    await act(async () => {
      root.render(<WatchedStreamPip {...props} />);
    });
    return props;
  }

  it("mounts when viewing a text room, Inbox/Space overview, or another voice room's PreJoinView", async () => {
    await renderPip({ activeRoomId: TEXT_ROOM_ID, presentedVoiceRoomId: null });
    expect(container.querySelector('[data-slot="watched-stream-pip"]')).not.toBeNull();
    expect(
      container.querySelector('[data-slot="mock-participant-video"]')?.getAttribute("data-compact"),
    ).toBe("false");

    // Inbox / Space overview (activeRoomId === null)
    await renderPip({ activeRoomId: null, presentedVoiceRoomId: null });
    expect(container.querySelector('[data-slot="watched-stream-pip"]')).not.toBeNull();

    // Another voice room's PreJoinView (presentedVoiceRoomId is the other room, not the active voice session room)
    await renderPip({
      activeRoomId: OTHER_VOICE_ROOM_ID,
      presentedVoiceRoomId: OTHER_VOICE_ROOM_ID,
    });
    expect(container.querySelector('[data-slot="watched-stream-pip"]')).not.toBeNull();
  });

  it("enforces the single WebGPU presenter invariant and hides on active voice room, deferred transition, settings overlay, leave call, and local-only shares", async () => {
    // Viewing active voice room directly
    await renderPip({ activeRoomId: VOICE_ROOM_ID, presentedVoiceRoomId: VOICE_ROOM_ID });
    expect(container.querySelector('[data-slot="watched-stream-pip"]')).toBeNull();

    // Deferred transition: activeRoomId already switched to text room, but VoiceRoomView for VOICE_ROOM_ID is still presented
    await renderPip({ activeRoomId: TEXT_ROOM_ID, presentedVoiceRoomId: VOICE_ROOM_ID });
    expect(container.querySelector('[data-slot="watched-stream-pip"]')).toBeNull();

    // Settings overlay covers workspace
    await renderPip({
      activeRoomId: TEXT_ROOM_ID,
      presentedVoiceRoomId: null,
      hideWorkspaceBehindSettings: true,
    });
    expect(container.querySelector('[data-slot="watched-stream-pip"]')).toBeNull();

    // Local screen share preview must NEVER appear in PiP
    const localKey = voiceVideoStreamKey(VOICE_ROOM_ID, {
      participantIdentity: ME_IDENTITY,
      trackSid: "TR_LOCAL_SCREEN",
    });
    await act(async () => {
      useVoiceStore.setState({
        joinState: {
          status: "success",
          data: makeSession({
            videoPublications: [
              {
                participantIdentity: ME_IDENTITY,
                trackSid: "TR_LOCAL_SCREEN",
                source: Track.Source.ScreenShare,
              },
            ],
            videoTracks: [
              makeBrowserVideoTrack(ME_IDENTITY, "TR_LOCAL_SCREEN", Track.Source.ScreenShare),
            ],
            watchedVideoStreamKeys: [localKey],
            activePipStreamKey: localKey,
          }),
        },
      });
    });
    await renderPip({ activeRoomId: TEXT_ROOM_ID, presentedVoiceRoomId: null });
    expect(container.querySelector('[data-slot="watched-stream-pip"]')).toBeNull();

    // Leaving call unmounts PiP
    await act(async () => {
      useVoiceStore.setState({ joinState: { status: "uninitialized" } });
    });
    await renderPip({ activeRoomId: TEXT_ROOM_ID, presentedVoiceRoomId: null });
    expect(container.querySelector('[data-slot="watched-stream-pip"]')).toBeNull();
  });

  it("returns to the active voice room and focuses the streamer on video click or Maximize button without stealing focus on mount", async () => {
    const externalInput = document.createElement("input");
    document.body.appendChild(externalInput);
    externalInput.focus();
    expect(document.activeElement).toBe(externalInput);

    try {
      const onReturnToRoom = vi.fn();
      await renderPip({ onReturnToRoom });

      // Mounting PiP must NOT steal keyboard focus from the chat composer / active control.
      expect(document.activeElement).toBe(externalInput);

      const pip = container.querySelector<HTMLElement>('[data-slot="watched-stream-pip"]');
      expect(pip).not.toBeNull();
      expect(pip?.getAttribute("role")).toBe("region");

      // Click body -> returns to voice room and sets focusedUserId.
      await act(async () => {
        pip?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(onReturnToRoom).toHaveBeenCalledWith("client-1", VOICE_ROOM_ID);
      const stateAfterBodyClick = useVoiceStore.getState().joinState;
      expect(
        stateAfterBodyClick.status === "success" && stateAfterBodyClick.data.focusedUserId,
      ).toBe("@alice:example.com");

      // Click explicit Maximize2 return button.
      onReturnToRoom.mockClear();
      await act(async () => {
        useVoiceStore.getState().setFocusedUserId(null);
      });
      const returnButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Return to Voice Lounge"]',
      );
      expect(returnButton).not.toBeNull();
      await act(async () => {
        returnButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(onReturnToRoom).toHaveBeenCalledWith("client-1", VOICE_ROOM_ID);
      const stateAfterBtnClick = useVoiceStore.getState().joinState;
      expect(
        stateAfterBtnClick.status === "success" && stateAfterBtnClick.data.focusedUserId,
      ).toBe("@alice:example.com");
    } finally {
      externalInput.remove();
    }
  });

  it("stops watching both video and audio on Stop watching click and announces stopped / stream ended", async () => {
    await renderPip();

    const liveRegion = container.querySelector('[data-slot="watched-stream-pip-live"]');
    await vi.waitFor(() => {
      expect(liveRegion?.textContent).toMatch(/Showing picture-in-picture stream from alice/i);
    });
    await vi.waitFor(() => {
      expect(
        container.querySelector('button[aria-label="Stop watching Alice\'s stream"]'),
      ).not.toBeNull();
    });

    const stopBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop watching Alice\'s stream"]',
    );
    expect(stopBtn).not.toBeNull();
    await act(async () => {
      stopBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(stopWatchingSpy).toHaveBeenCalledWith(ALICE_IDENTITY, "TR_ALICE_SCREEN");
    expect(container.querySelector('[data-slot="watched-stream-pip"]')).toBeNull();
    expect(liveRegion?.textContent).toBe("Stopped watching Alice's stream.");

    // Remount with active stream, then simulate remote streamer ending their stream.
    await act(async () => {
      useVoiceStore.setState({
        joinState: { status: "success", data: makeSession() },
      });
    });
    expect(container.querySelector('[data-slot="watched-stream-pip"]')).not.toBeNull();

    await act(async () => {
      useVoiceStore.setState({
        joinState: {
          status: "success",
          data: makeSession({
            videoPublications: [],
            videoTracks: [],
            watchedVideoStreamKeys: [],
            activePipStreamKey: null,
          }),
        },
      });
    });
    expect(container.querySelector('[data-slot="watched-stream-pip"]')).toBeNull();
    expect(liveRegion?.textContent).toBe("Alice's stream ended.");
  });

  it("renders inline StreamAudioControls synced with remote participant audio store when capture audio exists, and hides them otherwise", async () => {
    await renderPip();

    const muteBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Mute stream"]',
    );
    expect(muteBtn).not.toBeNull();
    expect(
      container.querySelector('[data-slot="watched-stream-pip-status-pill"] .lucide-volume-x'),
    ).toBeNull();

    await act(async () => {
      muteBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(
      selectRemoteParticipantCaptureAudioPreference(
        useRemoteParticipantAudioPreferenceStore.getState(),
        "client-1",
        "@alice:example.com",
      ).muted,
    ).toBe(true);
    expect(audioPlaybackMocks.applyRemoteParticipantAudioPreference).toHaveBeenCalledWith(
      "client-1",
      "@alice:example.com",
      [ALICE_IDENTITY],
    );
    expect(
      container.querySelector('[data-slot="watched-stream-pip-status-pill"] .lucide-volume-x'),
    ).not.toBeNull();

    // Without capture audio, inline StreamAudioControls are omitted.
    await act(async () => {
      useVoiceStore.setState({
        joinState: {
          status: "success",
          data: makeSession({ audioPublications: [], audioTracks: [] }),
        },
      });
    });
    expect(container.querySelector('[data-slot="stream-audio-controls"]')).toBeNull();
  });

  it("shows loading state while waiting for first video frame with working Return and Stop watching controls", async () => {
    useVoiceStore.setState({
      joinState: {
        status: "success",
        data: makeSession({ videoTracks: [] }),
      },
    });
    const onReturnToRoom = vi.fn();
    await renderPip({ onReturnToRoom });

    expect(container.querySelector('[data-slot="watched-stream-pip-loading"]')).not.toBeNull();
    expect(container.textContent).toContain("Loading stream...");
    expect(container.querySelector('[data-slot="mock-participant-video"]')).toBeNull();

    const returnButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Return to Voice Lounge"]',
    );
    await act(async () => {
      returnButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onReturnToRoom).toHaveBeenCalledWith("client-1", VOICE_ROOM_ID);
  });

  it("supports switching across multiple watched remote streams and prioritizes screen_share by default", async () => {
    const aliceKey = voiceVideoStreamKey(VOICE_ROOM_ID, {
      participantIdentity: ALICE_IDENTITY,
      trackSid: "TR_ALICE_SCREEN",
    });
    const bobKey = voiceVideoStreamKey(VOICE_ROOM_ID, {
      participantIdentity: BOB_IDENTITY,
      trackSid: "TR_BOB_CAM",
    });

    useVoiceStore.setState({
      joinState: {
        status: "success",
        data: makeSession({
          participants: [ME_IDENTITY, ALICE_IDENTITY, BOB_IDENTITY],
          videoPublications: [
            {
              participantIdentity: ALICE_IDENTITY,
              trackSid: "TR_ALICE_SCREEN",
              source: Track.Source.ScreenShare,
            },
            {
              participantIdentity: BOB_IDENTITY,
              trackSid: "TR_BOB_CAM",
              source: Track.Source.Camera,
            },
          ],
          videoTracks: [
            makeBrowserVideoTrack(ALICE_IDENTITY, "TR_ALICE_SCREEN", Track.Source.ScreenShare),
            makeBrowserVideoTrack(BOB_IDENTITY, "TR_BOB_CAM", Track.Source.Camera),
          ],
          watchedVideoStreamKeys: [aliceKey, bobKey],
          activePipStreamKey: null,
        }),
      },
    });

    await renderPip();

    // Defaults to screen_share (Alice) even though Bob's camera is last in watchedVideoStreamKeys.
    expect(
      container.querySelector('[data-slot="mock-participant-video"]')?.getAttribute("data-track-sid"),
    ).toBe("TR_ALICE_SCREEN");
    expect(
      container.querySelector('[data-slot="watched-stream-pip-switcher"]')?.textContent,
    ).toContain("1 / 2");

    const nextBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Next watched stream"]',
    );
    await act(async () => {
      nextBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(
      container.querySelector('[data-slot="mock-participant-video"]')?.getAttribute("data-track-sid"),
    ).toBe("TR_BOB_CAM");
    expect(
      container.querySelector('[data-slot="watched-stream-pip-switcher"]')?.textContent,
    ).toContain("2 / 2");
  });

  it("distinguishes drag threshold (>= 6px) from click-to-return, snaps to nearest corner, and persists corner in localStorage", async () => {
    const onReturnToRoom = vi.fn();
    await renderPip({ onReturnToRoom });

    const pip = container.querySelector<HTMLElement>('[data-slot="watched-stream-pip"]')!;
    expect(pip.getAttribute("data-pip-corner")).toBe("bottom-right");

    vi.spyOn(container, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 1000,
      bottom: 800,
      width: 1000,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(pip, "getBoundingClientRect").mockReturnValue({
      left: 664,
      top: 540,
      right: 984,
      bottom: 720,
      width: 320,
      height: 180,
      x: 664,
      y: 540,
      toJSON: () => ({}),
    });

    // Small movement (< 6px) must NOT drag and allows click-to-return.
    await act(async () => {
      pip.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1, clientX: 700, clientY: 600 }),
      );
      pip.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, button: 0, pointerId: 1, clientX: 703, clientY: 602 }),
      );
      pip.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 1, clientX: 703, clientY: 602 }),
      );
      pip.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(pip.getAttribute("data-pip-corner")).toBe("bottom-right");
    expect(onReturnToRoom).toHaveBeenCalledTimes(1);

    // Drag across container to top-left quadrant (>= 6px) -> snaps to top-left, persists, and suppresses post-drag click.
    onReturnToRoom.mockClear();
    await act(async () => {
      pip.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 2, clientX: 700, clientY: 600 }),
      );
      pip.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, button: 0, pointerId: 2, clientX: 100, clientY: 80 }),
      );
    });
    expect(pip.getAttribute("data-pip-dragging")).toBe("true");

    await act(async () => {
      pip.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 2, clientX: 100, clientY: 80 }),
      );
      pip.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(pip.getAttribute("data-pip-dragging")).toBeNull();
    expect(pip.getAttribute("data-pip-corner")).toBe("top-left");
    expect(window.localStorage.getItem(PIP_CORNER_STORAGE_KEY)).toBe("top-left");
    expect(onReturnToRoom).not.toHaveBeenCalled();

    // Drag cancelled via pointercancel must NOT swallow the next real click.
    onReturnToRoom.mockClear();
    await act(async () => {
      pip.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 3, clientX: 100, clientY: 80 }),
      );
      pip.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, button: 0, pointerId: 3, clientX: 250, clientY: 200 }),
      );
      pip.dispatchEvent(
        new PointerEvent("pointercancel", { bubbles: true, button: 0, pointerId: 3, clientX: 250, clientY: 200 }),
      );
      pip.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(pip.getAttribute("data-pip-corner")).toBe("top-left");
    expect(onReturnToRoom).toHaveBeenCalledTimes(1);

    // Off-element pointerup without a synthetic click must clear suppression after tick so next real click works.
    onReturnToRoom.mockClear();
    await act(async () => {
      pip.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 4, clientX: 700, clientY: 600 }),
      );
      pip.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, button: 0, pointerId: 4, clientX: 800, clientY: 80 }),
      );
      pip.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 4, clientX: 800, clientY: 80 }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    await act(async () => {
      pip.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(pip.getAttribute("data-pip-corner")).toBe("top-right");
    expect(onReturnToRoom).toHaveBeenCalledTimes(1);
  });

  it("announces stopped and ended streams when advancing to another watched stream in multi-stream mode", async () => {
    const aliceKey = voiceVideoStreamKey(VOICE_ROOM_ID, {
      participantIdentity: ALICE_IDENTITY,
      trackSid: "TR_ALICE_SCREEN",
    });
    const bobKey = voiceVideoStreamKey(VOICE_ROOM_ID, {
      participantIdentity: BOB_IDENTITY,
      trackSid: "TR_BOB_CAM",
    });

    await act(async () => {
      useVoiceStore.setState({
        joinState: {
          status: "success",
          data: makeSession({
            participants: [ME_IDENTITY, ALICE_IDENTITY, BOB_IDENTITY],
            videoPublications: [
              {
                participantIdentity: ALICE_IDENTITY,
                trackSid: "TR_ALICE_SCREEN",
                source: Track.Source.ScreenShare,
              },
              {
                participantIdentity: BOB_IDENTITY,
                trackSid: "TR_BOB_CAM",
                source: Track.Source.Camera,
              },
            ],
            videoTracks: [
              makeBrowserVideoTrack(ALICE_IDENTITY, "TR_ALICE_SCREEN", Track.Source.ScreenShare),
              makeBrowserVideoTrack(BOB_IDENTITY, "TR_BOB_CAM", Track.Source.Camera),
            ],
            watchedVideoStreamKeys: [aliceKey, bobKey],
            activePipStreamKey: aliceKey,
          }),
        },
      });
    });

    await renderPip();

    const liveRegion = container.querySelector('[data-slot="watched-stream-pip-live"]');
    await vi.waitFor(() => {
      expect(
        container.querySelector('button[aria-label="Stop watching Alice\'s stream"]'),
      ).not.toBeNull();
    });

    // Stop watching Alice while Bob remains watched -> PiP stays visible on Bob AND announces Alice stopped.
    const stopAliceBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop watching Alice\'s stream"]',
    );
    await act(async () => {
      stopAliceBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(container.querySelector('[data-slot="watched-stream-pip"]')).not.toBeNull();
    expect(
      container.querySelector('[data-slot="mock-participant-video"]')?.getAttribute("data-track-sid"),
    ).toBe("TR_BOB_CAM");
    expect(liveRegion?.textContent).toBe("Stopped watching Alice's stream.");

    // Add Alice back as a second stream while viewing Bob, then simulate Bob ending their stream -> announces Bob ended while advancing to Alice.
    await act(async () => {
      useVoiceStore.setState({
        joinState: {
          status: "success",
          data: makeSession({
            participants: [ME_IDENTITY, ALICE_IDENTITY, BOB_IDENTITY],
            videoPublications: [
              {
                participantIdentity: ALICE_IDENTITY,
                trackSid: "TR_ALICE_SCREEN",
                source: Track.Source.ScreenShare,
              },
              {
                participantIdentity: BOB_IDENTITY,
                trackSid: "TR_BOB_CAM",
                source: Track.Source.Camera,
              },
            ],
            videoTracks: [
              makeBrowserVideoTrack(ALICE_IDENTITY, "TR_ALICE_SCREEN", Track.Source.ScreenShare),
              makeBrowserVideoTrack(BOB_IDENTITY, "TR_BOB_CAM", Track.Source.Camera),
            ],
            watchedVideoStreamKeys: [aliceKey, bobKey],
            activePipStreamKey: bobKey,
          }),
        },
      });
    });

    await act(async () => {
      useVoiceStore.setState({
        joinState: {
          status: "success",
          data: makeSession({
            participants: [ME_IDENTITY, ALICE_IDENTITY],
            videoPublications: [
              {
                participantIdentity: ALICE_IDENTITY,
                trackSid: "TR_ALICE_SCREEN",
                source: Track.Source.ScreenShare,
              },
            ],
            videoTracks: [
              makeBrowserVideoTrack(ALICE_IDENTITY, "TR_ALICE_SCREEN", Track.Source.ScreenShare),
            ],
            watchedVideoStreamKeys: [aliceKey],
            activePipStreamKey: aliceKey,
          }),
        },
      });
    });

    expect(container.querySelector('[data-slot="watched-stream-pip"]')).not.toBeNull();
    expect(liveRegion?.textContent).toBe("Bob's stream ended.");
  });
});
