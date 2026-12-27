// @vitest-environment happy-dom

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomType, type VoipScreenShareRuntime } from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useNativeMediaRuntimeStore } from "../state/native-media-runtime-store";
import { useVoiceStore } from "../state/voice-store";
import {
  baseRoom,
  bridgeMocks,
  findWatchStreamButton,
  makeSession,
  makeVideoTrack,
  renderVoiceRoomView,
  setupVoiceRoomViewTest,
  teardownVoiceRoomViewTest,
  voiceStoreMocks,
  type VoiceRoomViewTestContext,
} from "./voice-room-view-test-harness";

describe("VoiceRoomView", () => {
  let context: VoiceRoomViewTestContext;

  beforeEach(() => {
    context = setupVoiceRoomViewTest();
  });

  afterEach(async () => {
    await teardownVoiceRoomViewTest(context);
  });

  it("asks before showing a remote stream in a shared voice room", async () => {
    const room = baseRoom({});
    const videoTrack = makeVideoTrack();
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: {
        status: "success",
        data: makeSession(room.room_id, videoTrack.value),
      },
    });

    await renderVoiceRoomView(context, room.room_id);

    const watchButton = findWatchStreamButton(context.container);
    expect(watchButton).not.toBeNull();
    expect(context.container.querySelector("video")).toBeNull();
    expect(videoTrack.attach).not.toHaveBeenCalled();

    await act(async () => {
      watchButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(voiceStoreMocks.watchRemoteVideoTrack).toHaveBeenCalledWith(
      "@alice:example.com:ALICE_DEVICE",
      "screen-track",
    );
    expect(findWatchStreamButton(context.container)).toBeNull();
    expect(context.container.querySelector("video")).not.toBeNull();
    expect(videoTrack.attach).toHaveBeenCalledTimes(1);
  });

  it("shows a remote stream immediately in a one-on-one direct call", async () => {
    const room = baseRoom({
      room_id: "!dm:example.com",
      display_name: "Alice",
      room_type: RoomType.Default,
      is_direct: true,
      member_count: 2,
    });
    const videoTrack = makeVideoTrack();
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: {
        status: "success",
        data: makeSession(room.room_id, videoTrack.value),
      },
    });

    await renderVoiceRoomView(context, room.room_id);

    expect(findWatchStreamButton(context.container)).toBeNull();
    expect(context.container.querySelector("video")).not.toBeNull();
    expect(videoTrack.attach).toHaveBeenCalledTimes(1);
  });

  it("does not disturb attached media for non-presentation session updates", async () => {
    const room = baseRoom({
      room_id: "!dm:example.com",
      display_name: "Alice",
      room_type: RoomType.Default,
      is_direct: true,
      member_count: 2,
    });
    const videoTrack = makeVideoTrack();
    const session = makeSession(room.room_id, videoTrack.value);
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: { status: "success", data: session },
    });

    await renderVoiceRoomView(context, room.room_id);

    await act(async () => {
      useVoiceStore.setState({
        joinState: {
          status: "success",
          data: {
            ...session,
            isPushToTalkActive: true,
            isTransmitting: true,
          },
        },
      });
    });

    expect(context.container.querySelector("video")).not.toBeNull();
    expect(videoTrack.attach).toHaveBeenCalledTimes(1);
    expect(videoTrack.detach).not.toHaveBeenCalled();
  });

  it("keeps remote video rendered while the app is out of focus", async () => {
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const room = baseRoom({
      room_id: "!dm:example.com",
      display_name: "Alice",
      room_type: RoomType.Default,
      is_direct: true,
      member_count: 2,
    });
    const videoTrack = makeVideoTrack();
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: {
        status: "success",
        data: makeSession(room.room_id, videoTrack.value),
      },
    });

    try {
      await renderVoiceRoomView(context, room.room_id);

      await act(async () => {
        window.dispatchEvent(new Event("blur"));
      });

      expect(context.container.querySelector("video")).not.toBeNull();
      expect(videoTrack.attach).toHaveBeenCalledTimes(1);
      expect(videoTrack.detach).not.toHaveBeenCalled();
    } finally {
      hasFocus.mockRestore();
    }
  });

  it("suspends only the local preview while the app is out of focus", async () => {
    const focused = true;
    const hasFocus = vi
      .spyOn(document, "hasFocus")
      .mockImplementation(() => focused);
    const room = baseRoom({});
    const videoTrack = makeVideoTrack(
      "local-screen-track",
      undefined,
      "@me:example.com:ME_DEVICE",
    );
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: {
        status: "success",
        data: {
          ...makeSession(room.room_id, videoTrack.value),
          isScreenSharing: true,
        },
      },
    });

    try {
      await renderVoiceRoomView(context, room.room_id);
      expect(context.container.querySelector("video")).not.toBeNull();
      expect(videoTrack.attach).toHaveBeenCalledTimes(1);

      await act(async () => {
        window.dispatchEvent(new Event("blur"));
      });
      expect(context.container.querySelector("video")).toBeNull();
      expect(
        context.container.querySelector(
          '[data-local-video-preview-suspended="true"]',
        ),
      ).not.toBeNull();
      expect(context.container.textContent).toContain(
        "Your stream is still running! Preview paused to save resources.",
      );
      expect(videoTrack.detach).toHaveBeenCalledTimes(1);
      const joinState = useVoiceStore.getState().joinState;
      expect(
        joinState.status === "success" && joinState.data.isScreenSharing,
      ).toBe(true);

      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(context.container.querySelector("video")).not.toBeNull();
      expect(videoTrack.attach).toHaveBeenCalledTimes(2);
    } finally {
      hasFocus.mockRestore();
    }
  });

  it("keeps the local preview visible while unfocused when pausing is disabled", async () => {
    bridgeMocks.getPreference.mockImplementation(async (key: string) =>
      key.endsWith("voip.pause_local_preview_when_unfocused") ? false : null,
    );
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const room = baseRoom({});
    const videoTrack = makeVideoTrack(
      "local-screen-track",
      undefined,
      "@me:example.com:ME_DEVICE",
    );
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: {
        status: "success",
        data: {
          ...makeSession(room.room_id, videoTrack.value),
          isScreenSharing: true,
        },
      },
    });

    try {
      await renderVoiceRoomView(context, room.room_id);

      await act(async () => {
        window.dispatchEvent(new Event("blur"));
      });

      expect(context.container.querySelector("video")).not.toBeNull();
      expect(
        context.container.querySelector(
          '[data-local-video-preview-suspended="true"]',
        ),
      ).toBeNull();
      expect(videoTrack.attach).toHaveBeenCalledTimes(1);
      expect(videoTrack.detach).not.toHaveBeenCalled();
    } finally {
      hasFocus.mockRestore();
    }
  });

  it("can show a watch button for an unsubscribed remote publication", async () => {
    const room = baseRoom({});
    const videoTrack = makeVideoTrack();
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: {
        status: "success",
        data: makeSession(room.room_id, videoTrack.value, false),
      },
    });

    await renderVoiceRoomView(context, room.room_id);

    const watchButton = findWatchStreamButton(context.container);
    expect(watchButton).not.toBeNull();
    expect(context.container.querySelector("video")).toBeNull();

    await act(async () => {
      watchButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(voiceStoreMocks.watchRemoteVideoTrack).toHaveBeenCalledWith(
      "@alice:example.com:ALICE_DEVICE",
      "screen-track",
    );
  });

  async function renderActiveScreenShare() {
    const room = baseRoom({});
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: {
        status: "success",
        data: {
          ...makeSession(room.room_id),
          isScreenSharing: true,
        },
      },
    });

    await renderVoiceRoomView(context, room.room_id);

    const trigger = context.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Screen share options"]',
    );
    expect(trigger).not.toBeNull();

    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent("pointerdown", {
        bubbles: true,
        button: 0,
      }));
    });
    const controlOverlay = trigger?.closest("[data-control-menu-open]");
    expect(controlOverlay?.getAttribute("data-control-menu-open")).toBe("true");

    return { controlOverlay, trigger };
  }

  function findOpenMenuAction(label: string) {
    return Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ).find((item) =>
      item.closest('[data-state="open"]')
      && item.textContent?.includes(label),
    );
  }

  it("stops an active screen share from its control menu", async () => {
    const { controlOverlay } = await renderActiveScreenShare();

    const stopAction = findOpenMenuAction("Stop screen share");
    expect(stopAction).not.toBeNull();

    await act(async () => {
      stopAction?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(voiceStoreMocks.setScreenSharing).toHaveBeenCalledWith(false);
    expect(controlOverlay?.getAttribute("data-control-menu-open")).toBe("false");
  });

  it("opens screen-share settings from an active screen-share control", async () => {
    await renderActiveScreenShare();

    const changeAction = findOpenMenuAction("Change stream settings");
    expect(changeAction).not.toBeNull();

    await act(async () => {
      changeAction?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(document.body.querySelector('[role="dialog"]')?.textContent)
      .toContain("Screen share dialog");
  });

  it("does not render an unresolved LiveKit handover participant", async () => {
    const room = baseRoom({});
    const transientIdentity = "opaque-livekit-transport-identity";
    const session = makeSession(room.room_id);
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: {
        status: "success",
        data: {
          ...session,
          participants: [
            "@me:example.com:ME_DEVICE",
            transientIdentity,
          ],
        },
      },
    });

    await renderVoiceRoomView(context, room.room_id);

    expect(context.container.textContent).not.toContain(transientIdentity);

    await act(async () => {
      useVoiceStore.setState({
        joinState: {
          status: "success",
          data: {
            ...session,
            participants: [
              "@me:example.com:ME_DEVICE",
              transientIdentity,
              "@alice:example.com:ALICE_DEVICE",
            ],
          },
        },
      });
    });

    expect(context.container.textContent).not.toContain(transientIdentity);
    expect(context.container.textContent).toContain("Alice");
  });

  it("shows existing voice participants in PreJoinView before joining", async () => {
    const room = baseRoom({});
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({ joinState: { status: "uninitialized" } });
    bridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      {
        user_id: "@alice:example.com",
        device_id: "ALICE_DEVICE",
        member_id: "@alice:example.com:ALICE_DEVICE",
        participant_identity_hints: ["@alice:example.com:ALICE_DEVICE"],
      },
    ]);

    await renderVoiceRoomView(context, room.room_id);

    await vi.waitFor(() => {
      expect(context.container.textContent).toContain("Alice is in voice");
    });
    expect(context.container.textContent).not.toContain("No one is in voice");
  });

  it("renders a single tile when a participant appears under both hashed and legacy LiveKit identities", async () => {
    const room = baseRoom({});
    const hashedAlice = "pLhnkEQDUGEKXByIEeWDaNDblwe3HuUDCWyhoe6O+K0";
    const legacyAlice = "@alice:example.com:ALICE_DEVICE";
    const videoTrack = makeVideoTrack("cam-track", "camera" as never, legacyAlice);
    const session = makeSession(room.room_id, videoTrack.value, false);
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: {
        status: "success",
        data: {
          ...session,
          participants: [
            hashedAlice,
            "@me:example.com:ME_DEVICE",
            legacyAlice,
          ],
          participantUserIds: {
            [hashedAlice]: "@alice:example.com",
            "@me:example.com:ME_DEVICE": "@me:example.com",
            [legacyAlice]: "@alice:example.com",
          },
          participantMuteStates: {
            [hashedAlice]: true,
            "@me:example.com:ME_DEVICE": false,
            [legacyAlice]: false,
          },
        },
      },
    });

    await renderVoiceRoomView(context, room.room_id);

    const aliceTiles = context.container.querySelectorAll('[role="button"][aria-label="Alice"]');
    expect(aliceTiles).toHaveLength(1);
    const watchButton = findWatchStreamButton(context.container);
    expect(watchButton).not.toBeNull();

    await act(async () => {
      watchButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(voiceStoreMocks.watchRemoteVideoTrack).toHaveBeenCalledWith(
      legacyAlice,
      "cam-track",
    );
  });

  it("does not blur the watch stream backdrop and renders the LIVE badge in the bottom right instead of a top-right camera badge", async () => {
    const room = baseRoom({});
    const videoTrack = makeVideoTrack("cam-track", "camera" as never);
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: {
        status: "success",
        data: makeSession(room.room_id, videoTrack.value, false),
      },
    });

    await renderVoiceRoomView(context, room.room_id);

    const backdrop = context.container.querySelector<HTMLElement>(
      '[data-slot="watch-stream-backdrop"]',
    );
    expect(backdrop).not.toBeNull();
    expect(backdrop?.className).not.toContain("backdrop-blur");

    const liveBadge = context.container.querySelector<HTMLElement>(
      '[data-slot="voice-participant-live"]',
    );
    expect(liveBadge).not.toBeNull();
    expect(liveBadge?.textContent).toBe("LIVE");
    expect(liveBadge?.getAttribute("aria-label")).toBe("Camera on");
    expect(liveBadge?.className).toContain("bottom-3");
    expect(liveBadge?.className).toContain("right-3");
    expect(liveBadge?.className).not.toContain("top-2");
    expect(context.container.textContent).not.toContain("Camera");
  });

  it("hides the header end-to-end encrypted badge when an encryption error is active", async () => {
    const room = baseRoom({});
    const session = makeSession(room.room_id);
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: {
        status: "success",
        data: {
          ...session,
          e2eeRequired: true,
          e2eeEnabled: true,
          e2eeError: null,
        },
      },
    });

    await renderVoiceRoomView(context, room.room_id);
    expect(context.container.textContent).toContain("End-to-End Encrypted");

    await act(async () => {
      useVoiceStore.setState({
        joinState: {
          status: "success",
          data: {
            ...session,
            e2eeRequired: true,
            e2eeEnabled: true,
            e2eeError: "failed to install remote MatrixRTC key",
          },
        },
      });
    });

    expect(context.container.textContent).not.toContain("End-to-End Encrypted");
  });

  it("resizes the voice chat sidebar and collapses it when dragged past minimum", async () => {
    localStorage.removeItem("layout.voiceChatWidth");
    const room = baseRoom({});
    const session = makeSession(room.room_id);
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: { status: "success", data: session },
    });

    await renderVoiceRoomView(
      context,
      room.room_id,
      (node) => node,
      <div data-testid="voice-chat-content">Voice chat body</div>,
    );

    const toggleChatButton = context.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show chat"]',
    );
    expect(toggleChatButton).not.toBeNull();

    await act(async () => {
      toggleChatButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const handle = context.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Resize voice chat panel"]',
    );
    expect(handle).not.toBeNull();
    const chatPanel = handle?.parentElement as HTMLElement;
    vi.spyOn(chatPanel, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 340,
      bottom: 600,
      width: 340,
      height: 600,
      toJSON: () => ({}),
    });
    vi.spyOn(chatPanel.parentElement!, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 1200,
      bottom: 600,
      width: 1200,
      height: 600,
      toJSON: () => ({}),
    });
    handle!.setPointerCapture = vi.fn();
    handle!.releasePointerCapture = vi.fn();
    handle!.hasPointerCapture = vi.fn(() => true);

    await act(async () => {
      handle!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, isPrimary: true, pointerId: 1, clientX: 800 }));
      handle!.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, button: 0, isPrimary: true, pointerId: 1, clientX: 740 }));
      handle!.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, isPrimary: true, pointerId: 1, clientX: 740 }));
    });

    expect(chatPanel.style.getPropertyValue("--panel-size")).toBe("400px");
    expect(localStorage.getItem("layout.voiceChatWidth")).toBe("400");

    vi.spyOn(chatPanel, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 400,
      bottom: 600,
      width: 400,
      height: 600,
      toJSON: () => ({}),
    });

    await act(async () => {
      handle!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, isPrimary: true, pointerId: 2, clientX: 800 }));
      // Drag right by 180px -> rawSize = 220 <= 288 - 64: collapses chat sidebar and keeps 400px saved.
      handle!.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, button: 0, isPrimary: true, pointerId: 2, clientX: 980 }));
      handle!.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, isPrimary: true, pointerId: 2, clientX: 980 }));
    });

    expect(context.container.querySelector('[data-testid="voice-chat-content"]')).toBeNull();
    expect(localStorage.getItem("layout.voiceChatWidth")).toBe("400");

    // Dragging left from the collapsed edge handle re-expands the chat sidebar at its saved width.
    const expandHandle = context.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Expand voice chat panel"]',
    );
    expect(expandHandle).not.toBeNull();
    expandHandle!.setPointerCapture = vi.fn();

    await act(async () => {
      expandHandle!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, isPrimary: true, pointerId: 3, clientX: 1200 }));
      expandHandle!.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, button: 0, isPrimary: true, pointerId: 3, clientX: 1160 }));
      expandHandle!.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, isPrimary: true, pointerId: 3, clientX: 1160 }));
      expandHandle!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    });

    expect(context.container.querySelector('[data-testid="voice-chat-content"]')).not.toBeNull();
    expect(localStorage.getItem("layout.voiceChatWidth")).toBe("400");
  });

  it("passes canJoinVoice from room permissions into PreJoinView without flashing denied while loading", async () => {
    const room = baseRoom({});
    let resolvePermissions!: (value: Record<string, boolean>) => void;
    bridgeMocks.getRoomPermissions.mockImplementationOnce(
      () => new Promise((resolve) => { resolvePermissions = resolve; }),
    );
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({ joinState: { status: "uninitialized" } });

    await renderVoiceRoomView(context, room.room_id);

    const findJoinButton = () =>
      Array.from(context.container.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
        button.textContent?.includes("Join Voice"),
      );

    expect(findJoinButton()?.disabled).toBe(false);
    expect(context.container.textContent).not.toContain(
      "Your role does not have permission to join voice in this room.",
    );

    await act(async () => {
      resolvePermissions({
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
        can_join_voice: false,
      });
    });

    await vi.waitFor(() => {
      expect(findJoinButton()?.disabled).toBe(true);
      expect(context.container.textContent).toContain(
        "Your role does not have permission to join voice in this room.",
      );
    });
  });

  it("preserves watched stream and focused participant across unmount and remount without Watch Stream amnesia", async () => {
    const room = baseRoom({});
    const videoTrack = makeVideoTrack();
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: {
        status: "success",
        data: makeSession(room.room_id, videoTrack.value),
      },
    });

    await renderVoiceRoomView(context, room.room_id);

    // Watch Alice's stream and focus Alice.
    await act(async () => {
      findWatchStreamButton(context.container)?.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    expect(findWatchStreamButton(context.container)).toBeNull();
    expect(context.container.querySelector("video")).not.toBeNull();

    await vi.waitFor(() => {
      expect(
        context.container.querySelector('[role="button"][aria-label="Alice"]'),
      ).not.toBeNull();
    });
    await act(async () => {
      context.container
        .querySelector('[role="button"][aria-label="Alice"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(
      context.container.querySelector('button[aria-label="Stop watching"]'),
    ).not.toBeNull();

    // Simulate navigating away (VoiceRoomView unmounts completely) then returning.
    await act(async () => {
      context.root.render(null);
    });
    expect(context.container.querySelector("video")).toBeNull();

    await renderVoiceRoomView(context, room.room_id);

    // Must resume directly in focus mode showing the video — never re-prompting "Watch Stream".
    expect(findWatchStreamButton(context.container)).toBeNull();
    expect(context.container.querySelector("video")).not.toBeNull();
    expect(
      context.container.querySelector('button[aria-label="Stop watching"]'),
    ).not.toBeNull();
  });

  it("shows a dismissible screen-share performance notice with Settings action and resets on config change", async () => {
    const room = baseRoom({});
    const session = {
      ...makeSession(room.room_id),
      isScreenSharing: true,
    };
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: { status: "success", data: session },
    });

    const buildRuntime = (
      width: number,
      height: number,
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
      height,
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
        encode_submit_total_us: submitted * 10_000,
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
      width,
    });

    await renderVoiceRoomView(context, room.room_id);
    expect(
      context.container.querySelector('[data-slot="screen-share-performance-notice"]'),
    ).toBeNull();

    // Feed warmup + 4 bottleneck ticks on 4K60.
    let revision = 1;
    let arrivals = 60;
    let submitted = 60;
    let drops = 0;
    await act(async () => {
      const store = useNativeMediaRuntimeStore.getState();
      store.activateSession({
        session_id: session.sessionId,
        generation: 1,
        revision,
        runtime: buildRuntime(3840, 2160, 60, arrivals, submitted, drops),
        active_speakers: [],
      });
      for (let index = 0; index < 2; index += 1) {
        revision += 1;
        arrivals += 60;
        submitted += 60;
        store.applyScreenShareRuntime({
          session_id: session.sessionId,
          generation: 1,
          revision,
          runtime: buildRuntime(3840, 2160, 60, arrivals, submitted, drops),
        });
      }
      for (let index = 0; index < 4; index += 1) {
        revision += 1;
        arrivals += 100;
        submitted += 48;
        drops += 4;
        store.applyScreenShareRuntime({
          session_id: session.sessionId,
          generation: 1,
          revision,
          runtime: buildRuntime(3840, 2160, 48, arrivals, submitted, drops),
        });
      }
    });

    const notice = context.container.querySelector(
      '[data-slot="screen-share-performance-notice"]',
    );
    expect(notice).not.toBeNull();
    expect(notice?.getAttribute("role")).toBe("status");
    expect(notice?.getAttribute("aria-live")).toBe("polite");
    expect(notice?.textContent).toContain(
      "Stream limited by system performance (48/60 fps)",
    );

    // Clicking Settings opens the ScreenShareDialog.
    const settingsButton = Array.from(notice?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent?.trim() === "Settings",
    );
    expect(settingsButton).not.toBeNull();
    await act(async () => {
      settingsButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(context.container.querySelector('[role="dialog"]')?.textContent).toContain(
      "Screen share dialog",
    );

    // Clicking Dismiss notice hides the stage notice.
    const dismissButton = notice?.querySelector<HTMLButtonElement>(
      'button[aria-label="Dismiss notice"]',
    );
    expect(dismissButton).not.toBeNull();
    await act(async () => {
      dismissButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(
      context.container.querySelector('[data-slot="screen-share-performance-notice"]'),
    ).toBeNull();

    // Reconfiguring to 1440p60 resets dismissal so a new sustained bottleneck surfaces again.
    await act(async () => {
      const store = useNativeMediaRuntimeStore.getState();
      for (let index = 0; index < 3; index += 1) {
        revision += 1;
        arrivals += 60;
        submitted += 60;
        store.applyScreenShareRuntime({
          session_id: session.sessionId,
          generation: 1,
          revision,
          runtime: buildRuntime(2560, 1440, 60, arrivals, submitted, drops),
        });
      }
      for (let index = 0; index < 4; index += 1) {
        revision += 1;
        arrivals += 100;
        submitted += 46;
        drops += 4;
        store.applyScreenShareRuntime({
          session_id: session.sessionId,
          generation: 1,
          revision,
          runtime: buildRuntime(2560, 1440, 46, arrivals, submitted, drops),
        });
      }
    });
    expect(
      context.container.querySelector('[data-slot="screen-share-performance-notice"]')
        ?.textContent,
    ).toContain("Stream limited by system performance (46/60 fps)");

    // Suppressed when screen sharing stops or while reconnecting (isLoading).
    await act(async () => {
      useVoiceStore.setState({
        joinState: {
          status: "success",
          data: { ...session, isScreenSharing: false },
        },
      });
    });
    expect(
      context.container.querySelector('[data-slot="screen-share-performance-notice"]'),
    ).toBeNull();

    await act(async () => {
      useVoiceStore.setState({
        joinState: {
          status: "loading",
          attemptId: "attempt-1",
          clientId: "client-1",
          roomId: room.room_id,
          startedAt: 1,
          manualMuted: false,
          isDeafened: false,
        },
      });
    });
    expect(
      context.container.querySelector('[data-slot="screen-share-performance-notice"]'),
    ).toBeNull();
  });

  it("shows replacement room join CTA instead of voice permission error on an upgraded voice room", async () => {
    const oldRoom = baseRoom({
      room_id: "!old-voice:example.com",
      display_name: "De Stinkhoek",
      upgrade: {
        predecessor_room_id: null,
        successor_room_id: "!new-voice-v12",
        successor_reason: "This room has been replaced",
      },
    });
    useClientStore.setState({ activeClientId: "client-1" });
    useRoomStore.setState({ rooms: [oldRoom], activeRoomId: oldRoom.room_id });
    useVoiceStore.setState({ joinState: { status: "uninitialized" } });

    await renderVoiceRoomView(context, oldRoom.room_id);

    expect(bridgeMocks.getRoomPermissions).not.toHaveBeenCalled();
    expect(bridgeMocks.getRoomVoiceParticipants).not.toHaveBeenCalled();
    expect(bridgeMocks.previewRoomByAddress).toHaveBeenCalledWith("!new-voice-v12", "client-1");
    expect(context.container.textContent).toContain("This room has been replaced");
    expect(context.container.textContent).toContain("Join replacement");
    expect(context.container.textContent).not.toContain(
      "Your role does not have permission to join voice in this room.",
    );
    expect(context.container.textContent).not.toContain("Join Voice");
  });

  it("shows RoomUpgradeBanner above the active voice stage when the current call room is upgraded", async () => {
    const oldRoom = baseRoom({
      room_id: "!old-voice:example.com",
      display_name: "De Stinkhoek",
      upgrade: {
        predecessor_room_id: null,
        successor_room_id: "!new-voice-v12",
        successor_reason: "This room has been replaced",
      },
    });
    const newRoom = baseRoom({
      room_id: "!new-voice-v12",
      display_name: "De Stinkhoek",
      upgrade: {
        predecessor_room_id: "!old-voice:example.com",
        successor_room_id: null,
        successor_reason: null,
      },
    });
    useClientStore.setState({ activeClientId: "client-1" });
    useRoomStore.setState({ rooms: [oldRoom, newRoom], activeRoomId: oldRoom.room_id });
    useVoiceStore.setState({
      joinState: {
        status: "success",
        data: makeSession(oldRoom.room_id),
      },
    });

    await renderVoiceRoomView(context, oldRoom.room_id);

    const banner = context.container.querySelector('[data-slot="status-panel"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("This room has been replaced");
    expect(banner?.textContent).toContain("Open replacement");
  });
});
