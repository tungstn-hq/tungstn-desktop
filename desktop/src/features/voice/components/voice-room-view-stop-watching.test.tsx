// @vitest-environment happy-dom

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomType } from "@/core/types";
import { useRoomStore } from "@/stores/room-store";
import { type VoiceVideoTrack, useVoiceStore } from "../state/voice-store";
import {
  baseRoom,
  commandMocks,
  findStopWatchingButtons,
  findWatchStreamButton,
  makeSession,
  makeVideoTrack,
  renderVoiceRoomView,
  setupVoiceRoomViewTest,
  teardownVoiceRoomViewTest,
  voiceStoreMocks,
  type VoiceRoomViewTestContext,
} from "./voice-room-view-test-harness";

describe("VoiceRoomView stop watching controls", () => {
  let context: VoiceRoomViewTestContext;

  beforeEach(() => {
    context = setupVoiceRoomViewTest();
  });

  afterEach(async () => {
    await teardownVoiceRoomViewTest(context);
  });

  it("uses the red control to stop watching while a participant is focused", async () => {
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

    expect(context.container.querySelector('button[aria-label="Disconnect"]')).not.toBeNull();

    await act(async () => {
      findWatchStreamButton(context.container)?.dispatchEvent(new MouseEvent("click", {
        bubbles: true,
      }));
    });

    await vi.waitFor(() => {
      expect(context.container.querySelector('[role="button"][aria-label="Alice"]')).not.toBeNull();
    });
    const aliceTile = context.container.querySelector<HTMLElement>(
      '[role="button"][aria-label="Alice"]',
    );
    await act(async () => {
      aliceTile?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const stopWatchingButton = context.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop watching"]',
    );
    expect(stopWatchingButton).not.toBeNull();
    expect(stopWatchingButton?.querySelector(".lucide-monitor-x")).not.toBeNull();

    await act(async () => {
      stopWatchingButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(commandMocks.leaveVoiceCall).not.toHaveBeenCalled();
    expect(voiceStoreMocks.stopWatchingRemoteVideoTrack).toHaveBeenCalledWith(
      "@alice:example.com:ALICE_DEVICE",
      "screen-track",
    );
    expect(context.container.querySelector('button[aria-label="Disconnect"]')).not.toBeNull();
    expect(findWatchStreamButton(context.container)).not.toBeNull();
  });

  it("keeps the red control as disconnect when a focused participant has no stream", async () => {
    const room = baseRoom({});
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: {
        status: "success",
        data: makeSession(room.room_id),
      },
    });

    await renderVoiceRoomView(context, room.room_id);

    await vi.waitFor(() => {
      expect(context.container.querySelector('[role="button"][aria-label="Alice"]')).not.toBeNull();
    });
    const aliceTile = context.container.querySelector<HTMLElement>(
      '[role="button"][aria-label="Alice"]',
    );
    await act(async () => {
      aliceTile?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(findStopWatchingButtons(context.container)).toHaveLength(0);
    const disconnectButton = context.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Disconnect"]',
    );
    expect(disconnectButton).not.toBeNull();

    await act(async () => {
      disconnectButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(commandMocks.leaveVoiceCall).toHaveBeenCalledTimes(1);
    expect(voiceStoreMocks.stopWatchingRemoteVideoTrack).not.toHaveBeenCalled();
  });

  it("shows a per-card stop watching control for visible remote streams in grid view", async () => {
    const room = baseRoom({
      room_id: "!dm:example.com",
      display_name: "Alice",
      room_type: RoomType.Default,
      is_direct: true,
      member_count: 2,
    });
    const videoTrack = makeVideoTrack("camera-track", "camera" as VoiceVideoTrack["source"]);
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: {
        status: "success",
        data: makeSession(room.room_id, videoTrack.value),
      },
    });

    await renderVoiceRoomView(context, room.room_id);

    expect(context.container.querySelector('button[aria-label="Disconnect"]')).not.toBeNull();
    const stopWatchingButtons = findStopWatchingButtons(context.container);
    expect(stopWatchingButtons).toHaveLength(1);
    expect(stopWatchingButtons[0]?.querySelector(".lucide-video-off")).not.toBeNull();

    await act(async () => {
      stopWatchingButtons[0]?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(commandMocks.leaveVoiceCall).not.toHaveBeenCalled();
    expect(voiceStoreMocks.stopWatchingRemoteVideoTrack).toHaveBeenCalledWith(
      "@alice:example.com:ALICE_DEVICE",
      "camera-track",
    );
    expect(context.container.querySelector('button[aria-label="Disconnect"]')).not.toBeNull();
  });

  it("uses the stop camera icon when the focused participant is sharing camera", async () => {
    const room = baseRoom({});
    const videoTrack = makeVideoTrack("camera-track", "camera" as VoiceVideoTrack["source"]);
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: {
        status: "success",
        data: makeSession(room.room_id, videoTrack.value),
      },
    });

    await renderVoiceRoomView(context, room.room_id);

    await act(async () => {
      findWatchStreamButton(context.container)?.dispatchEvent(new MouseEvent("click", {
        bubbles: true,
      }));
    });

    await vi.waitFor(() => {
      expect(context.container.querySelector('[role="button"][aria-label="Alice"]')).not.toBeNull();
    });
    const aliceTile = context.container.querySelector<HTMLElement>(
      '[role="button"][aria-label="Alice"]',
    );
    await act(async () => {
      aliceTile?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const stopWatchingButton = context.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop watching"]',
    );
    expect(stopWatchingButton?.querySelector(".lucide-video-off")).not.toBeNull();
    expect(stopWatchingButton?.querySelector(".lucide-monitor-x")).toBeNull();
  });
});
