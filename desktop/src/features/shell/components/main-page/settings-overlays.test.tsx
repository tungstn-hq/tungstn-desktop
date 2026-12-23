// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAppCommands } from "@/app/register-app-commands";
import { RoomType, type RoomSummary, type SpaceSummary } from "@/core/types";
import { useShellStore } from "@/features/shell/state/shell-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { SettingsOverlays } from "./settings-overlays";

vi.mock("@/features/room-settings", () => ({
  RoomSettingsPage: ({
    room,
    onClose,
  }: {
    room: RoomSummary;
    onClose: () => void;
  }) => (
    <button data-settings-kind="room" onClick={onClose}>
      {room.display_name}
    </button>
  ),
}));

vi.mock("@/features/spaces", () => ({
  SpaceSettingsPage: ({
    space,
    onClose,
  }: {
    space: SpaceSummary;
    onClose: () => void;
  }) => (
    <button data-settings-kind="space" onClick={onClose}>
      {space.display_name}
    </button>
  ),
}));

vi.mock("@/features/settings", () => ({
  SettingsPage: ({ onClose }: { onClose: () => void }) => (
    <button data-settings-kind="account" onClick={onClose}>
      Account settings
    </button>
  ),
}));

registerAppCommands();

describe("SettingsOverlays", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useShellStore.setState({
      commandPaletteOpen: false,
      settingsOverlayStack: [],
      settingsOverlayClosing: false,
    });
    useRoomStore.setState({
      rooms: [
        makeRoom("!alice:example.com", "Alice", false),
        makeRoom("!bob:example.com", "Bob", true),
      ],
    });
    useSpaceStore.setState({
      spaces: [makeSpace()],
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    vi.runAllTimers();
    vi.useRealTimers();
    container.remove();
    useShellStore.setState({
      commandPaletteOpen: false,
      settingsOverlayStack: [],
      settingsOverlayClosing: false,
    });
    useRoomStore.setState({ rooms: [] });
    useSpaceStore.setState({ spaces: [] });
  });

  it.each([
    ["room", () => useShellStore.getState().openRoomSettings("client-1", "!alice:example.com")],
    ["direct room", () => useShellStore.getState().openRoomSettings("client-1", "!bob:example.com")],
    ["space", () => useShellStore.getState().openSpaceSettings("client-1", "!space:example.com")],
    ["account", () => useShellStore.getState().openSettings()],
  ])("renders %s settings through the shared overlay frame", async (_label, open) => {
    await act(async () => {
      root.render(createElement(SettingsOverlays));
      open();
    });

    const frame = container.querySelector<HTMLElement>("[data-settings-overlay]");
    expect(frame).not.toBeNull();
    expect(frame?.dataset.shortcutScope).toBe("modal");
    expect(frame?.getAttribute("role")).toBe("dialog");
  });

  it("uses the same dialog-close command for the settings back button", async () => {
    await act(async () => {
      root.render(createElement(SettingsOverlays));
      useShellStore.getState().openRoomSettings("client-1", "!alice:example.com");
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-settings-kind='room']")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(useShellStore.getState().settingsOverlayClosing).toBe(true);
    expect(
      container.querySelector("[data-settings-overlay]")?.classList.contains("settings-exit"),
    ).toBe(true);

    await act(async () => {
      vi.runAllTimers();
    });

    expect(container.querySelector("[data-settings-overlay]")).toBeNull();
  });
});

function makeRoom(
  roomId: string,
  displayName: string,
  isDirect: boolean,
): RoomSummary {
  return {
    client_id: "client-1",
    room_id: roomId,
    display_name: displayName,
    avatar_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade: {
      predecessor_room_id: null,
      successor_reason: null,
      successor_room_id: null,
    },
    room_type: RoomType.Default,
    membership: "Joined",
    is_encrypted: true,
    is_direct: isDirect,
    invite_sender_id: null,
    can_invite: true,
    unread_count: 0,
    highlight_count: 0,
    last_event_timestamp: null,
    last_event_preview: null,
    push_rule: "Notify",
    member_count: 2,
  };
}

function makeSpace(): SpaceSummary {
  return {
    client_id: "client-1",
    space_id: "!space:example.com",
    display_name: "Alice and Bob",
    order: null,
    avatar_url: null,
    banner_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade: {
      predecessor_room_id: null,
      successor_reason: null,
      successor_room_id: null,
    },
    membership: "Joined",
  };
}
