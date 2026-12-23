// @vitest-environment happy-dom

import { Track } from "livekit-client";
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  baseRoom,
  findStopWatchingButtons,
  findWatchStreamButton,
  makeSession,
  makeVideoTrack,
  renderVoiceRoomView,
  setupVoiceRoomViewTest,
  teardownVoiceRoomViewTest,
  type VoiceRoomViewTestContext,
} from "./voice-room-view-test-harness";
import {
  UserContextMenuContext,
  type UserMenuIdentity,
} from "@/components/user-context-menu";
import { RoomType } from "@/core/types";
import { useRoomStore } from "@/stores/room-store";
import {
  selectRemoteParticipantAudioPreference,
  selectRemoteParticipantCaptureAudioPreference,
  useRemoteParticipantAudioPreferenceStore,
} from "../state/remote-participant-audio-preferences";
import { useVoiceStore } from "../state/voice-store";
import { gridTileOverlapsStageControls } from "./voice-room-participant-model";

describe("stream panel capture-audio controls", () => {
  let context: VoiceRoomViewTestContext;
  let openedMenus: UserMenuIdentity[];

  beforeEach(() => {
    openedMenus = [];
    useRemoteParticipantAudioPreferenceStore.setState({
      preferencesByAccount: {},
      capturePreferencesByAccount: {},
    });
    context = setupVoiceRoomViewTest();
  });

  afterEach(async () => {
    await teardownVoiceRoomViewTest(context);
    document.body
      .querySelectorAll("[data-radix-popper-content-wrapper]")
      .forEach((node) => node.remove());
  });

  async function renderStage(roomId: string) {
    const showMenu = vi.fn((_event, identity: UserMenuIdentity) => {
      openedMenus.push(identity);
    });
    await renderVoiceRoomView(context, roomId, (stage) =>
      createElement(UserContextMenuContext.Provider, { value: showMenu }, stage),
    );
    return showMenu;
  }

  it("renders bottom-center split mute + vertical volume slider on a watched remote stream with capture audio without focusing the tile", async () => {
    const room = baseRoom({
      room_id: "!dm:example.com",
      display_name: "Alice",
      room_type: RoomType.Default,
      is_direct: true,
      member_count: 2,
    });
    const videoTrack = makeVideoTrack();
    const session = makeSession(room.room_id, videoTrack.value, true);
    session.audioPublications = [
      {
        participantIdentity: "@alice:example.com:ALICE_DEVICE",
        trackSid: "screen-audio-track",
        source: Track.Source.ScreenShareAudio,
      },
    ];
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({ joinState: { status: "success", data: session } });

    await renderStage(room.room_id);

    await vi.waitFor(() => {
      expect(
        context.container.querySelector('[role="button"][aria-label="Alice"]'),
      ).not.toBeNull();
    });
    const aliceTile = context.container.querySelector<HTMLElement>(
      '[role="button"][aria-label="Alice"]',
    );
    const streamControls = aliceTile?.querySelector<HTMLElement>(
      '[data-slot="stream-audio-controls"]',
    );
    expect(streamControls).not.toBeNull();
    expect(streamControls?.className).toContain("left-1/2");
    expect(streamControls?.className).toContain("-translate-x-1/2");

    const muteButton = streamControls?.querySelector<HTMLButtonElement>(
      'button[aria-label="Mute stream"]',
    );
    const volumeButton = streamControls?.querySelector<HTMLButtonElement>(
      'button[aria-label="Adjust stream volume"]',
    );
    expect(muteButton).not.toBeNull();
    expect(volumeButton).not.toBeNull();
    expect(muteButton?.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      muteButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    // Mutes only capture audio, leaves voice preference untouched, and does not enter focus mode.
    expect(
      selectRemoteParticipantCaptureAudioPreference(
        useRemoteParticipantAudioPreferenceStore.getState(),
        room.client_id,
        "@alice:example.com",
      ),
    ).toEqual({ volumePercent: 100, muted: true });
    expect(
      selectRemoteParticipantAudioPreference(
        useRemoteParticipantAudioPreferenceStore.getState(),
        room.client_id,
        "@alice:example.com",
      ),
    ).toEqual({ volumePercent: 100, muted: false });
    expect(
      streamControls?.querySelector('button[aria-label="Unmute stream"]')?.getAttribute("aria-pressed"),
    ).toBe("true");
    // Focus mode renders StripTile with aria-pressed; staying in grid mode means no strip tiles.
    expect(context.container.querySelector('[aria-pressed][aria-label="Alice"]')).toBeNull();

    // Open the vertical volume slider popout via the right-side split button.
    await act(async () => {
      volumeButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(streamControls?.getAttribute("data-volume-popover-open")).toBe("true");
    const verticalSliderRoot = document.body.querySelector<HTMLElement>(
      '[data-slot="slider"][data-orientation="vertical"]',
    );
    expect(verticalSliderRoot).not.toBeNull();
    const sliderThumb = document.body.querySelector<HTMLElement>(
      '[role="slider"][aria-label="Stream volume"]',
    );
    expect(sliderThumb).not.toBeNull();
    expect(sliderThumb?.getAttribute("aria-orientation")).toBe("vertical");
    expect(sliderThumb?.getAttribute("aria-valuenow")).toBe("100");

    await act(async () => {
      sliderThumb?.focus();
      sliderThumb?.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true,
        key: "ArrowDown",
      }));
    });

    expect(
      selectRemoteParticipantCaptureAudioPreference(
        useRemoteParticipantAudioPreferenceStore.getState(),
        room.client_id,
        "@alice:example.com",
      ),
    ).toEqual({ volumePercent: 99, muted: true });
    expect(
      selectRemoteParticipantAudioPreference(
        useRemoteParticipantAudioPreferenceStore.getState(),
        room.client_id,
        "@alice:example.com",
      ),
    ).toEqual({ volumePercent: 100, muted: false });
    expect(context.container.querySelector('[aria-pressed][aria-label="Alice"]')).toBeNull();
  });

  it("hides stream audio controls when the participant has no capture audio or is local", async () => {
    const room = baseRoom({
      room_id: "!dm:example.com",
      display_name: "Alice",
      room_type: RoomType.Default,
      is_direct: true,
      member_count: 2,
    });
    const remoteVideo = makeVideoTrack();
    const localVideo = makeVideoTrack(
      "local-screen",
      Track.Source.ScreenShare,
      "@me:example.com:ME_DEVICE",
    );
    const session = makeSession(room.room_id, remoteVideo.value, true);
    session.isScreenSharing = true;
    session.videoPublications.push({
      participantIdentity: localVideo.value.participantIdentity,
      trackSid: localVideo.value.trackSid,
      source: localVideo.value.source,
    });
    session.videoTracks.push(localVideo.value);
    session.audioPublications = [
      {
        participantIdentity: "@me:example.com:ME_DEVICE",
        trackSid: "local-screen-audio",
        source: Track.Source.ScreenShareAudio,
      },
    ];
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({ joinState: { status: "success", data: session } });

    await renderStage(room.room_id);

    expect(context.container.querySelector('[data-slot="stream-audio-controls"]')).toBeNull();
  });

  it("opens the user context menu when right-clicking a camera stream panel with capture audio", async () => {
    const room = baseRoom({
      room_id: "!dm:example.com",
      display_name: "Alice",
      room_type: RoomType.Default,
      is_direct: true,
      member_count: 2,
    });
    const videoTrack = makeVideoTrack("cam-track", Track.Source.Camera);
    const session = makeSession(room.room_id, videoTrack.value, true);
    session.audioPublications = [
      {
        participantIdentity: "@alice:example.com:ALICE_DEVICE",
        trackSid: "cam-audio-track",
        source: Track.Source.Camera,
      },
    ];
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({ joinState: { status: "success", data: session } });

    await renderStage(room.room_id);

    await vi.waitFor(() => {
      expect(
        context.container.querySelector('[role="button"][aria-label="Alice"]'),
      ).not.toBeNull();
    });
    const aliceTile = context.container.querySelector<HTMLElement>(
      '[role="button"][aria-label="Alice"]',
    );
    expect(aliceTile?.querySelector('[data-slot="stream-audio-controls"]')).not.toBeNull();

    await act(async () => {
      aliceTile?.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true,
        button: 2,
        clientX: 40,
        clientY: 40,
      }));
    });

    expect(openedMenus).toEqual([
      {
        clientId: "client-1",
        userId: "@alice:example.com",
        displayName: "Alice",
        roomId: "!dm:example.com",
      },
    ]);
  });

  it("gates stream audio controls on Watch/Stop-Watching in a shared voice room, omits them on StripTile in focus mode, and keeps VoiceRoomControlOverlay backdrop pointer-events-none", async () => {
    const room = baseRoom({});
    const videoTrack = makeVideoTrack();
    const session = makeSession(room.room_id, videoTrack.value, true);
    session.audioPublications = [
      {
        participantIdentity: "@alice:example.com:ALICE_DEVICE",
        trackSid: "screen-audio-track",
        source: Track.Source.ScreenShareAudio,
      },
    ];
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({ joinState: { status: "success", data: session } });

    await renderStage(room.room_id);
    await vi.waitFor(() => {
      expect(
        context.container.querySelector('[role="button"][aria-label="Alice"]'),
      ).not.toBeNull();
    });

    // Hidden before clicking Watch Stream.
    expect(context.container.querySelector('[data-slot="stream-audio-controls"]')).toBeNull();

    const controlOverlay = context.container.querySelector<HTMLElement>("[data-control-menu-open]");
    expect(controlOverlay).not.toBeNull();
    expect(controlOverlay?.className).toContain("pointer-events-none");
    expect(controlOverlay?.className).not.toContain("group-hover:pointer-events-auto");

    // Click Watch Stream -> controls appear.
    await act(async () => {
      findWatchStreamButton(context.container)?.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    expect(context.container.querySelector('[data-slot="stream-audio-controls"]')).not.toBeNull();

    // Enter focus mode -> controls render on the focused main tile only, not on StripTile.
    const aliceTile = context.container.querySelector<HTMLElement>(
      '[role="button"][aria-label="Alice"]',
    );
    await act(async () => {
      aliceTile?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const aliceButtons = Array.from(
      context.container.querySelectorAll<HTMLElement>('[role="button"][aria-label="Alice"]'),
    );
    expect(aliceButtons).toHaveLength(2);
    const focusedMain = aliceButtons.find((el) => !el.hasAttribute("aria-pressed"));
    const stripTile = aliceButtons.find((el) => el.hasAttribute("aria-pressed"));
    expect(focusedMain?.querySelector('[data-slot="stream-audio-controls"]')).not.toBeNull();
    expect(stripTile?.querySelector('[data-slot="stream-audio-controls"]')).toBeNull();

    // Exit focus mode and stop watching -> controls hide again.
    await act(async () => {
      focusedMain?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {
      findStopWatchingButtons(context.container)[0]?.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    expect(context.container.querySelector('[data-slot="stream-audio-controls"]')).toBeNull();
  });

  it("detects bottom-row grid tiles that overlap the centered stage control overlay", () => {
    expect(gridTileOverlapsStageControls({ columnStart: 1, row: 1 }, 2, 2, 1200)).toBe(false);
    expect(gridTileOverlapsStageControls({ columnStart: 1, row: 1 }, 1, 1, 1200)).toBe(true);
    expect(gridTileOverlapsStageControls({ columnStart: 2, row: 2 }, 2, 2, 1200)).toBe(true);
    expect(gridTileOverlapsStageControls({ columnStart: 3, row: 1 }, 2, 1, 1200)).toBe(false);
    expect(gridTileOverlapsStageControls({ columnStart: 3, row: 1 }, 2, 1, 700)).toBe(true);
  });
});
