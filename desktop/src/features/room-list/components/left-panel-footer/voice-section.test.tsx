// @vitest-environment happy-dom

import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Track } from "livekit-client";
import {
  selectRemoteParticipantCaptureAudioPreference,
  selectScreenSharePerformanceBottleneck,
  useNativeMediaRuntimeStore,
  useRemoteParticipantAudioPreferenceStore,
  useVoiceStore,
  voiceVideoStreamKey,
  type VoiceSession,
} from "@/features/voice";
import * as roomBridge from "@/core/bridge/rooms";
import { MemberPresence, MemberRole, type VoipScreenShareRuntime } from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { CollapsedVoiceControls } from "./collapsed-voice-controls";
import { LeftPanelVoiceSection } from "./voice-section";
import {
  formatScreenShareOptionsTooltip,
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
    useNativeMediaRuntimeStore.getState().clearSession();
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

  it("shows a sidebar screen-share warning dot in expanded and collapsed controls, respects dismissal, and avoids non-bottleneck re-renders", async () => {
    const sharingSession: VoiceSession = {
      ...voiceSession(),
      isScreenSharing: true,
    };
    const makeRuntime = (
      actualFps: number,
      arrivals: number,
      submitted: number,
      drops: number,
    ): VoipScreenShareRuntime => ({
      acceleration: "hardware",
      actual_fps_millihertz: actualFps * 1_000,
      backend: "linux_portal_pipe_wire",
      codec: "h264",
      dropped_frames: 0,
      effective_bitrate_bps: 20_000_000,
      effective_fps_millihertz: 60_000,
      encoded_frames: submitted,
      encoder: "nvenc-h264",
      fallback_reason: null,
      height: 2160,
      macos_metrics: null,
      memory_path: "hardware_zero_copy",
      pipeline_metrics: {
        admission_skips: 0,
        cadence_buffer_depth: 0,
        cadence_buffer_overflow_drops: 0,
        cadence_frames_received: submitted,
        cadence_rebuffer_events: 0,
        cadence_scheduler_missed_ticks: 0,
        cadence_ticks: submitted,
        capture_arrivals: arrivals,
        conversions_completed: submitted,
        conversions_submitted: submitted,
        deadline_lateness_max_us: 0,
        delivery_drops: 0,
        encode_submit_max_us: 0,
        encode_submit_total_us: submitted * 9_000,
        encoder_poll_max_us: 0,
        encoder_poll_total_us: 0,
        frames_forwarded: submitted,
        frames_submitted: submitted,
        outputs_delivered: submitted,
        outputs_ready: submitted,
        ring_full_drops: drops,
        static_suppression_ticks: 0,
        surface_starvation_drops: 0,
        ticks_without_frame: 0,
        vpp_fallbacks: 0,
      },
      requested_bitrate_bps: 20_000_000,
      requested_fps_millihertz: 60_000,
      target_fps: 60,
      width: 3840,
    });

    await act(async () => {
      root.render(
        <LeftPanelVoiceSection
          session={sharingSession}
          voiceRoomName="Voice Lounge"
          voiceSpaceName={null}
          showVoiceLatencyTooltip
          onOpenVoiceSettings={() => undefined}
        />,
      );
    });

    expect(
      container.querySelector('[data-slot="screen-share-performance-indicator"]'),
    ).toBeNull();
    const initialRenders = voiceSessionControlsRenderSpy.mock.calls.length;

    // Healthy 1s runtime ticks must not re-render VoiceSessionControls.
    let revision = 1;
    let arrivals = 60;
    let submitted = 60;
    let drops = 0;
    await act(async () => {
      const store = useNativeMediaRuntimeStore.getState();
      store.activateSession({
        session_id: sharingSession.sessionId,
        generation: 1,
        revision,
        runtime: makeRuntime(60, arrivals, submitted, drops),
        active_speakers: [],
      });
      for (let index = 0; index < 3; index += 1) {
        revision += 1;
        arrivals += 60;
        submitted += 60;
        store.applyScreenShareRuntime({
          session_id: sharingSession.sessionId,
          generation: 1,
          revision,
          runtime: makeRuntime(60, arrivals, submitted, drops),
        });
      }
    });
    expect(voiceSessionControlsRenderSpy).toHaveBeenCalledTimes(initialRenders);
    expect(
      container.querySelector('[data-slot="screen-share-performance-indicator"]'),
    ).toBeNull();

    // 4 consecutive bottleneck ticks surface the dot on the active screen-share button.
    await act(async () => {
      const store = useNativeMediaRuntimeStore.getState();
      for (let index = 0; index < 4; index += 1) {
        revision += 1;
        arrivals += 100;
        submitted += 48;
        drops += 4;
        store.applyScreenShareRuntime({
          session_id: sharingSession.sessionId,
          generation: 1,
          revision,
          runtime: makeRuntime(48, arrivals, submitted, drops),
        });
      }
    });
    expect(
      container.querySelector('[data-slot="screen-share-performance-indicator"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[aria-label="Screen share options"]'),
    ).not.toBeNull();

    // Collapsed controls also render the indicator dot during an active bottleneck.
    await act(async () => {
      root.render(
        <CollapsedVoiceControls
          session={sharingSession}
          visible
          onLeaveCall={() => undefined}
          onChangeScreenShareSettings={() => undefined}
          onOpenVoiceSettings={() => undefined}
          onStopCamera={() => undefined}
          onStopScreenShare={() => undefined}
          onToggleCamera={() => undefined}
          onToggleDeafened={() => undefined}
          onToggleMuted={() => undefined}
          onToggleScreenShare={() => undefined}
        />,
      );
    });
    expect(
      container.querySelector('[data-slot="screen-share-performance-indicator"]'),
    ).not.toBeNull();

    // Dismissing clears the alert dot while keeping the passive hover tooltip informative.
    await act(async () => {
      useNativeMediaRuntimeStore.getState().dismissScreenSharePerformanceWarning();
    });
    expect(
      container.querySelector('[data-slot="screen-share-performance-indicator"]'),
    ).toBeNull();
    const bottleneck = selectScreenSharePerformanceBottleneck(
      useNativeMediaRuntimeStore.getState(),
      sharingSession.sessionId,
    );
    expect(bottleneck).toEqual({
      sessionId: sharingSession.sessionId,
      actualFps: 48,
      targetFps: 60,
      dismissed: true,
    });
    const fakeT = ((_key: string, opts?: { actualFps?: number; targetFps?: number; defaultValue?: string }) =>
      (opts?.defaultValue ?? "")
        .replace("{{actualFps}}", String(opts?.actualFps ?? ""))
        .replace("{{targetFps}}", String(opts?.targetFps ?? ""))) as Parameters<
      typeof formatScreenShareOptionsTooltip
    >[1];
    expect(formatScreenShareOptionsTooltip(bottleneck, fakeT)).toBe(
      "Screen share options — FPS limited by system performance (48/60 fps)",
    );
    expect(formatScreenShareOptionsTooltip(null, fakeT)).toBe(
      "Screen share options",
    );
  });
});
