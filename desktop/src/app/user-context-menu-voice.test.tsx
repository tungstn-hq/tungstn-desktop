// @vitest-environment happy-dom

import { Track } from "livekit-client";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUserContextMenu } from "@/components/user-context-menu";
import { UserContextMenuProvider } from "@/features/room-members";
import {
  selectRemoteParticipantAudioPreference,
  selectRemoteParticipantCaptureAudioPreference,
  useRemoteParticipantAudioPreferenceStore,
  useVoiceParticipantMenuContext,
  useVoiceStore,
  type VoiceSession,
} from "@/features/voice";
import { useClientStore } from "@/stores/client-store";

vi.mock("@/core/bridge/profile", () => ({
  getMyProfile: vi.fn(async () => ({ user_id: "@me:example.com" })),
}));

vi.mock("@/core/bridge/rooms", () => ({
  createDirectMessage: vi.fn(),
  getRoomMembers: vi.fn(async () => []),
  getRoomPowerLevels: vi.fn(),
  getRoomPowerLevelTags: vi.fn(),
  getRoomPermissions: vi.fn(async () => ({ can_change_roles: false })),
  setRoomUserPowerLevel: vi.fn(),
}));

function ContextMenuTriggerTarget({
  clientId,
  userId,
  displayName,
}: {
  clientId: string;
  userId: string;
  displayName: string;
}) {
  const onContextMenu = useUserContextMenu(clientId, userId, displayName, "!voice:example.com");
  return createElement(
    "div",
    {
      "data-testid": "user-target",
      onContextMenu,
    },
    displayName,
  );
}

function activeSession(withCaptureAudio: boolean): VoiceSession {
  return {
    sessionId: "session-1",
    roomId: "!voice:example.com",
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
    participantUserIds: {
      "@me:example.com:ME_DEVICE": "@me:example.com",
      "@alice:example.com:ALICE_DEVICE": "@alice:example.com",
    },
    activeSpeakers: [],
    participantMuteStates: {
      "@me:example.com:ME_DEVICE": false,
      "@alice:example.com:ALICE_DEVICE": false,
    },
    isCameraSharing: false,
    isCameraSharingPending: false,
    isScreenSharing: false,
    isScreenSharingPending: false,
    mediaError: null,
    videoPublications: withCaptureAudio
      ? [{
        participantIdentity: "@alice:example.com:ALICE_DEVICE",
        trackSid: "TR_screen",
        source: Track.Source.ScreenShare,
      }]
      : [],
    videoTracks: [],
    audioPublications: withCaptureAudio
      ? [{
        participantIdentity: "@alice:example.com:ALICE_DEVICE",
        trackSid: "TR_screen_audio",
        source: Track.Source.ScreenShareAudio,
      }]
      : [],
    audioTracks: [],
  };
}

describe("UserContextMenuProvider voice integration", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useClientStore.setState({
      activeClientId: "client-1",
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
    useRemoteParticipantAudioPreferenceStore.setState({
      preferencesByAccount: {},
      capturePreferencesByAccount: {},
    });
    useVoiceStore.setState({ joinState: { status: "uninitialized" } });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    useVoiceStore.setState({ joinState: { status: "uninitialized" } });
    document.body
      .querySelectorAll("[data-radix-popper-content-wrapper]")
      .forEach((node) => node.remove());
  });

  it("shows primary and secondary capture-audio sliders in the user context menu when the user shares capture audio", async () => {
    useVoiceStore.setState({
      joinState: { status: "success", data: activeSession(true) },
    });

    await act(async () => {
      root.render(
        <UserContextMenuProvider useVoiceContext={useVoiceParticipantMenuContext}>
          <ContextMenuTriggerTarget
            clientId="client-1"
            userId="@alice:example.com"
            displayName="Alice"
          />
        </UserContextMenuProvider>,
      );
    });

    const target = container.querySelector<HTMLElement>('[data-testid="user-target"]');
    await act(async () => {
      target?.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true,
        button: 2,
        clientX: 20,
        clientY: 20,
      }));
    });

    await vi.waitFor(() => {
      const menu = document.body.querySelector('[role="menu"]');
      expect(menu).not.toBeNull();
      expect(menu?.textContent).toContain("Volume");
      expect(menu?.textContent).toContain("Stream volume");
      expect(menu?.textContent).toContain("Mute stream");
    });

    const streamVolumeItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) => item.textContent?.includes("Stream volume"));
    const muteStreamItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]'),
    ).find((item) => item.textContent?.includes("Mute stream"));

    await act(async () => {
      streamVolumeItem?.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true,
        key: "ArrowLeft",
      }));
    });
    await act(async () => {
      muteStreamItem?.click();
    });

    expect(
      selectRemoteParticipantCaptureAudioPreference(
        useRemoteParticipantAudioPreferenceStore.getState(),
        "client-1",
        "@alice:example.com",
      ),
    ).toEqual({ volumePercent: 99, muted: true });
    expect(
      selectRemoteParticipantAudioPreference(
        useRemoteParticipantAudioPreferenceStore.getState(),
        "client-1",
        "@alice:example.com",
      ),
    ).toEqual({ volumePercent: 100, muted: false });
  });

  it("shows only the primary voice slider when the user is in voice without capture audio", async () => {
    useVoiceStore.setState({
      joinState: { status: "success", data: activeSession(false) },
    });

    await act(async () => {
      root.render(
        <UserContextMenuProvider useVoiceContext={useVoiceParticipantMenuContext}>
          <ContextMenuTriggerTarget
            clientId="client-1"
            userId="@alice:example.com"
            displayName="Alice"
          />
        </UserContextMenuProvider>,
      );
    });

    const target = container.querySelector<HTMLElement>('[data-testid="user-target"]');
    await act(async () => {
      target?.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true,
        button: 2,
        clientX: 20,
        clientY: 20,
      }));
    });

    await vi.waitFor(() => {
      const menu = document.body.querySelector('[role="menu"]');
      expect(menu).not.toBeNull();
      expect(menu?.textContent).toContain("Volume");
      expect(menu?.textContent).not.toContain("Stream volume");
      expect(menu?.textContent).not.toContain("Mute stream");
    });
  });

  it("uses the camera icon when the capture audio source is camera even if a silent screen share is active", async () => {
    const session = activeSession(true);
    session.audioPublications = [
      {
        participantIdentity: "@alice:example.com:ALICE_DEVICE",
        trackSid: "TR_cam_audio",
        source: Track.Source.Camera,
      },
    ];
    useVoiceStore.setState({
      joinState: { status: "success", data: session },
    });

    await act(async () => {
      root.render(
        <UserContextMenuProvider useVoiceContext={useVoiceParticipantMenuContext}>
          <ContextMenuTriggerTarget
            clientId="client-1"
            userId="@alice:example.com"
            displayName="Alice"
          />
        </UserContextMenuProvider>,
      );
    });

    const target = container.querySelector<HTMLElement>('[data-testid="user-target"]');
    await act(async () => {
      target?.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true,
        button: 2,
        clientX: 20,
        clientY: 20,
      }));
    });

    await vi.waitFor(() => {
      const streamItem = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((item) => item.textContent?.includes("Stream volume"));
      expect(streamItem?.querySelector(".lucide-video")).not.toBeNull();
    });
  });
});
