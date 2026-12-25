// @vitest-environment happy-dom

import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Track } from "livekit-client";
import {
  selectRemoteParticipantCaptureAudioPreference,
  useRemoteParticipantAudioPreferenceStore,
  useVoiceStore,
  voiceVideoStreamKey,
  type VoiceSession,
} from "@/features/voice";
import * as roomBridge from "@/core/bridge/rooms";
import { MemberPresence, MemberRole } from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { LeftPanelVoiceSection } from "./voice-section";
import {
  formatVoiceEncryptionStatus,
  UserStatusBadge,
  useMutedPushToTalkFeedback,
} from "./voice-status";

const voiceSessionControlsRenderSpy = vi.hoisted(() => vi.fn());

vi.mock("./voice-session-controls", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./voice-session-controls")>();
  const Original = actual.VoiceSessionControls;
  const TrackedVoiceSessionControls = (props: ComponentProps<typeof Original>) => {
    voiceSessionControlsRenderSpy();
    return <Original {...props} />;
  };
  return {
    ...actual,
    VoiceSessionControls: TrackedVoiceSessionControls,
  };
});

function voiceSession(): VoiceSession {
  return {
    sessionId: "session-1",
    roomId: "!voice:example.org",
    clientId: "client-1",
    liveKitServerUrl: "wss://livekit.example.org",
    isMuted: false,
    isDeafened: false,
    isPushToTalkEnabled: false,
    isPushToTalkActive: false,
    isTransmitting: true,
    e2eeRequired: false,
    e2eeEnabled: false,
    e2eeSetup: false,
    e2eeKeyId: null,
    e2eeAuthority: null,
    e2eeVerificationRequired: false,
    e2eeError: null,
    participants: ["@me:example.org"],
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
  };
}

function FeedbackAvatar({ session }: { session: VoiceSession }) {
  const { feedbackActive, warningOpen } = useMutedPushToTalkFeedback(session);
  return (
    <button type="button" aria-label="Open user menu">
      <UserStatusBadge
        voiceSession={session}
        borderClassName="border-background"
        warningActive={feedbackActive}
        warningOpen={warningOpen}
      />
    </button>
  );
}

describe("left panel voice status", () => {
  let container: HTMLDivElement;
  let root: Root;
  const refreshVoiceConnectionStats = vi.fn(async () => undefined);

  beforeEach(() => {
    vi.useFakeTimers();
    refreshVoiceConnectionStats.mockClear();
    voiceSessionControlsRenderSpy.mockClear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useVoiceStore.setState({
      voiceConnectionStats: {
        sessionId: "session-1",
        latencyMs: 37,
        packetLossPercent: 0.5,
      },
      refreshVoiceConnectionStats,
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    useVoiceStore.setState({ voiceConnectionStats: null });
    vi.useRealTimers();
  });

  it("renders the current session sample and keeps the existing polling cadence", async () => {
    await act(async () => {
      root.render(
        <LeftPanelVoiceSection
          session={voiceSession()}
          voiceRoomName="Voice Lounge"
          voiceSpaceName={null}
          showVoiceLatencyTooltip
          onOpenVoiceSettings={() => undefined}
        />,
      );
    });

    expect(
      container.querySelector(
        'button[aria-label="Voice connection details, latency 37ms"]',
      ),
    ).not.toBeNull();
    expect(refreshVoiceConnectionStats).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(refreshVoiceConnectionStats).toHaveBeenCalledTimes(2);
  });

  it("does not display a sample belonging to another session", async () => {
    useVoiceStore.setState({
      voiceConnectionStats: {
        sessionId: "session-previous",
        latencyMs: 999,
        packetLossPercent: 99,
      },
    });

    await act(async () => {
      root.render(
        <LeftPanelVoiceSection
          session={voiceSession()}
          voiceRoomName="Voice Lounge"
          voiceSpaceName={null}
          showVoiceLatencyTooltip
          onOpenVoiceSettings={() => undefined}
        />,
      );
    });

    expect(
      container.querySelector(
        'button[aria-label="Voice connection details, latency Measuring..."]',
      ),
    ).not.toBeNull();
    expect(container.textContent).not.toContain("999ms");
  });

  it.each([
    [false, "Push to talk idle"],
    [true, "Transmitting audio"],
  ])("keeps push-to-talk activity on the avatar when transmitting is %s", async (isTransmitting, label) => {
    const session = { ...voiceSession(), isPushToTalkEnabled: true, isTransmitting };
    await act(async () => {
      root.render(
        <>
          <LeftPanelVoiceSection
            session={session}
            voiceRoomName="Voice Lounge"
            voiceSpaceName={null}
            showVoiceLatencyTooltip
            onOpenVoiceSettings={() => undefined}
          />
          <FeedbackAvatar session={session} />
        </>,
      );
    });

    const header = container.querySelector('[data-voice-panel-state] [aria-live="polite"]')!;
    expect(header.querySelectorAll("button")).toHaveLength(2);
    expect(header.querySelector('button[aria-label^="Voice connection details"]')).not.toBeNull();
    expect(header.querySelector('button[aria-label="Leave voice call"]')).not.toBeNull();
    expect(container.querySelector(`button[aria-label="${label}"]`)).toBeNull();
    expect(container.querySelector('button[aria-label="Open user menu"] [role="img"]')?.getAttribute("aria-label")).toBe(label);
    expect(container.querySelector('button[aria-label="Mute"]')).not.toBeNull();
  });

  it("shows a timed blocked push-to-talk warning on the avatar without moving focus", async () => {
    const session = { ...voiceSession(), isPushToTalkEnabled: true, isMuted: true, isTransmitting: false };
    const render = (isPushToTalkActive: boolean) => root.render(
      <>
        <input aria-label="Message" />
        <FeedbackAvatar session={{ ...session, isPushToTalkActive }} />
      </>,
    );
    await act(async () => { render(false); });
    const input = container.querySelector("input")!;
    input.focus();

    await act(async () => { render(true); });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(
      "Unmute or undeafen to transmit while holding push to talk.",
    );
    expect(container.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("Push to talk blocked");
    expect(document.activeElement).toBe(input);

    await act(async () => { vi.advanceTimersByTime(3_000); });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(container.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("Muted");
    expect(document.activeElement).toBe(input);
  });

  it("formats encryption statuses and hides the header lock icon when an encryption error is active", async () => {
    const t = ((_key: string, options?: { defaultValue?: string }) =>
      options?.defaultValue ?? _key) as Parameters<typeof formatVoiceEncryptionStatus>[1];
    expect(formatVoiceEncryptionStatus({ ...voiceSession(), e2eeEnabled: true, e2eeRequired: true }, t))
      .toBe("End-to-end");
    expect(formatVoiceEncryptionStatus({ ...voiceSession(), e2eeRequired: true, e2eeEnabled: false }, t))
      .toBe("Setting up");
    expect(formatVoiceEncryptionStatus({ ...voiceSession(), e2eeRequired: false, e2eeEnabled: false }, t))
      .toBe("Not end-to-end");
    expect(
      formatVoiceEncryptionStatus(
        { ...voiceSession(), e2eeEnabled: true, e2eeError: "MatrixRTC key material is invalid" },
        t,
      ),
    ).toBe("Error");
    expect(
      formatVoiceEncryptionStatus(
        { ...voiceSession(), e2eeEnabled: true, e2eeVerificationRequired: true, e2eeError: "err" },
        t,
      ),
    ).toBe("Verification needed");

    await act(async () => {
      root.render(
        <LeftPanelVoiceSection
          session={{ ...voiceSession(), e2eeEnabled: true, e2eeRequired: true }}
          voiceRoomName="Voice Lounge"
          voiceSpaceName={null}
          showVoiceLatencyTooltip
          onOpenVoiceSettings={() => undefined}
        />,
      );
    });
    expect(container.querySelector('[aria-label="End-to-end encrypted"]')).not.toBeNull();

    await act(async () => {
      root.render(
        <LeftPanelVoiceSection
          session={{
            ...voiceSession(),
            e2eeEnabled: true,
            e2eeRequired: true,
            e2eeError: "MatrixRTC key material is invalid",
          }}
          voiceRoomName="Voice Lounge"
          voiceSpaceName={null}
          showVoiceLatencyTooltip
          onOpenVoiceSettings={() => undefined}
        />,
      );
    });
    expect(container.querySelector('[aria-label="End-to-end encrypted"]')).toBeNull();
  });

  it("keeps voice control icons non-shrinking with compact horizontal padding", async () => {
    await act(async () => {
      root.render(
        <LeftPanelVoiceSection
          session={voiceSession()}
          voiceRoomName="Voice Lounge"
          voiceSpaceName={null}
          showVoiceLatencyTooltip
          onOpenVoiceSettings={() => undefined}
        />,
      );
    });

    for (const label of ["Mute", "Deafen"]) {
      const btn = container.querySelector(`button[aria-label="${label}"]`);
      expect(btn).not.toBeNull();
      expect(btn?.className).toContain("[&_svg]:shrink-0");
      expect(btn?.className).toContain("px-1");
    }

    for (const label of ["Share screen", "Start camera"]) {
      const btn = container.querySelector(`button[aria-label="${label}"]`);
      expect(btn).not.toBeNull();
      expect(btn?.className).toContain("[&_svg]:shrink-0");
      expect(btn?.className).toContain("px-2");
    }
  });

  it("does not re-render VoiceSessionControls when voiceConnectionStats updates", async () => {
    const session = voiceSession();
    await act(async () => {
      root.render(
        <LeftPanelVoiceSection
          session={session}
          voiceRoomName="Voice Lounge"
          voiceSpaceName={null}
          showVoiceLatencyTooltip
          onOpenVoiceSettings={() => undefined}
        />,
      );
    });

    expect(voiceSessionControlsRenderSpy).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector(
        'button[aria-label="Voice connection details, latency 37ms"]',
      ),
    ).not.toBeNull();

    await act(async () => {
      useVoiceStore.setState({
        voiceConnectionStats: {
          sessionId: "session-1",
          latencyMs: 64,
          packetLossPercent: 1.5,
        },
      });
      vi.advanceTimersByTime(2_000);
    });

    expect(
      container.querySelector(
        'button[aria-label="Voice connection details, latency 64ms"]',
      ),
    ).not.toBeNull();
    expect(refreshVoiceConnectionStats).toHaveBeenCalledTimes(2);
    expect(voiceSessionControlsRenderSpy).toHaveBeenCalledTimes(1);
  });

  it("turns the room/space header into a clickable return button only when away from the voice room", async () => {
    const onReturnToVoiceRoom = vi.fn();

    await act(async () => {
      root.render(
        <LeftPanelVoiceSection
          session={voiceSession()}
          voiceRoomName="Voice Lounge"
          voiceSpaceName="Team Space"
          isViewingVoiceRoom={false}
          onReturnToVoiceRoom={onReturnToVoiceRoom}
          showVoiceLatencyTooltip
          onOpenVoiceSettings={() => undefined}
        />,
      );
    });

    const returnBtn = container.querySelector<HTMLButtonElement>(
      '[data-slot="voice-return-to-room-button"]',
    );
    expect(returnBtn).not.toBeNull();
    expect(returnBtn?.textContent).toBe("Voice Lounge / Team Space");
    expect(returnBtn?.getAttribute("aria-label")).toBe("Return to Voice Lounge");

    await act(async () => {
      returnBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onReturnToVoiceRoom).toHaveBeenCalledTimes(1);

    // When already viewing the voice room, render static text instead of a button.
    await act(async () => {
      root.render(
        <LeftPanelVoiceSection
          session={voiceSession()}
          voiceRoomName="Voice Lounge"
          voiceSpaceName="Team Space"
          isViewingVoiceRoom
          onReturnToVoiceRoom={onReturnToVoiceRoom}
          showVoiceLatencyTooltip
          onOpenVoiceSettings={() => undefined}
        />,
      );
    });

    expect(
      container.querySelector('[data-slot="voice-return-to-room-button"]'),
    ).toBeNull();
    expect(container.textContent).toContain("Voice Lounge / Team Space");
  });

  it("renders a compact Watching strip with mute and stop-watching controls when watching remote streams", async () => {
    const getRoomMembersSpy = vi
      .spyOn(roomBridge, "getRoomMembers")
      .mockResolvedValue([
        {
          user_id: "@alice:example.org",
          display_name: "Alice",
          avatar_url: null,
          role: MemberRole.Member,
          presence: MemberPresence.Online,
          power_level: 0,
          is_creator: false,
        },
        {
          user_id: "@bob:example.org",
          display_name: "Bob",
          avatar_url: null,
          role: MemberRole.Member,
          presence: MemberPresence.Online,
          power_level: 0,
          is_creator: false,
        },
      ]);
    const stopWatchingSpy = vi.fn(async () => undefined);
    const setFocusedUserIdSpy = vi.fn();
    const onReturnToVoiceRoom = vi.fn();
    const originalStopWatching = useVoiceStore.getState().stopWatchingRemoteVideoTrack;
    const originalSetFocused = useVoiceStore.getState().setFocusedUserId;

    useClientStore.setState({
      myProfile: {
        user_id: "@me:example.org",
        device_id: "ME",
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
    useVoiceStore.setState({
      stopWatchingRemoteVideoTrack: stopWatchingSpy,
      setFocusedUserId: setFocusedUserIdSpy,
    });

    const aliceKey = voiceVideoStreamKey("!voice:example.org", {
      participantIdentity: "@alice:example.org:ALICE",
      trackSid: "TR_ALICE",
    });
    const bobKey = voiceVideoStreamKey("!voice:example.org", {
      participantIdentity: "@bob:example.org:BOB",
      trackSid: "TR_BOB",
    });

    const watchingSession: VoiceSession = {
      ...voiceSession(),
      participants: [
        "@me:example.org",
        "@alice:example.org:ALICE",
        "@bob:example.org:BOB",
      ],
      participantUserIds: {
        "@me:example.org": "@me:example.org",
        "@alice:example.org:ALICE": "@alice:example.org",
        "@bob:example.org:BOB": "@bob:example.org",
      },
      videoPublications: [
        {
          participantIdentity: "@alice:example.org:ALICE",
          trackSid: "TR_ALICE",
          source: Track.Source.ScreenShare,
        },
        {
          participantIdentity: "@bob:example.org:BOB",
          trackSid: "TR_BOB",
          source: Track.Source.Camera,
        },
      ],
      audioPublications: [
        {
          participantIdentity: "@alice:example.org:ALICE",
          trackSid: "TR_ALICE_AUDIO",
          source: Track.Source.ScreenShareAudio,
        },
      ],
      watchedVideoStreamKeys: [aliceKey, bobKey],
      activePipStreamKey: aliceKey,
    };

    try {
      await act(async () => {
        root.render(
          <LeftPanelVoiceSection
            session={watchingSession}
            voiceRoomName="Voice Lounge"
            voiceSpaceName={null}
            isViewingVoiceRoom={false}
            onReturnToVoiceRoom={onReturnToVoiceRoom}
            showVoiceLatencyTooltip
            onOpenVoiceSettings={() => undefined}
          />,
        );
        await Promise.resolve();
      });

      const strip = container.querySelector('[data-slot="voice-watching-strip"]');
      expect(strip).not.toBeNull();
      expect(strip?.textContent).toContain("Watching Alice +1");

      // Inline mute stream toggles capture audio preference.
      const muteBtn = strip?.querySelector<HTMLButtonElement>(
        'button[aria-label="Mute stream"]',
      );
      expect(muteBtn).not.toBeNull();
      await act(async () => {
        muteBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(
        selectRemoteParticipantCaptureAudioPreference(
          useRemoteParticipantAudioPreferenceStore.getState(),
          "client-1",
          "@alice:example.org",
        ).muted,
      ).toBe(true);

      // Stop watching button calls stopWatchingRemoteVideoTrack.
      const stopBtn = strip?.querySelector<HTMLButtonElement>(
        'button[aria-label="Stop watching Alice\'s stream"]',
      );
      expect(stopBtn).not.toBeNull();
      await act(async () => {
        stopBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(stopWatchingSpy).toHaveBeenCalledWith(
        "@alice:example.org:ALICE",
        "TR_ALICE",
      );
    } finally {
      getRoomMembersSpy.mockRestore();
      useVoiceStore.setState({
        stopWatchingRemoteVideoTrack: originalStopWatching,
        setFocusedUserId: originalSetFocused,
      });
      useClientStore.setState({ myProfile: null });
    }
  });
});
