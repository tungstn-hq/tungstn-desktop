import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAppCommands } from "@/app/register-app-commands";
import { commandIds } from "./ids";
import { dispatchCommand } from "./dispatch";
import type { CommandContext } from "./types";
import type { RoomSummary } from "@/core/types";
import { RoomType } from "@/core/types";
import { useShellStore } from "@/features/shell";
import { useNavigationStore } from "@/features/navigation";
import { getDefaultShortcuts } from "@/core/shortcuts/keymap";
import { useNotificationStore } from "@/stores/notification-store";
import { useRoomStore } from "@/stores/room-store";

const ctx: CommandContext = {
  source: "keyboard",
  activeRoomId: null,
  target: null,
};

registerAppCommands();

function makeRoom(roomId: string, unreadCount: number): RoomSummary {
  return {
    client_id: "client-1",
    room_id: roomId,
    display_name: roomId,
    avatar_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade: {
      predecessor_room_id: null,
      successor_room_id: null,
      successor_reason: null,
    },
    room_type: RoomType.Default,
    membership: "Joined",
    is_encrypted: false,
    is_direct: false,
    invite_sender_id: null,
    can_invite: true,
    unread_count: unreadCount,
    highlight_count: 0,
    last_event_timestamp: null,
    last_event_preview: null,
    push_rule: "Notify",
    member_count: 2,
  };
}

describe("app commands", () => {
  afterEach(() => {
    vi.useRealTimers();
    useShellStore.setState({
      commandPaletteOpen: false,
      settingsOverlayStack: [],
      settingsOverlayClosing: false,
    });
    useRoomStore.setState({ rooms: [], activeRoomId: null, isLoading: false });
    useNotificationStore.setState({
      isLoading: false,
      hasInitialized: false,
      roomNotifications: {},
      spaceNotifications: {},
      roomUnread: {},
      spaceUnread: {},
    });
  });

  it("opens and closes settings through command dispatch", async () => {
    vi.useFakeTimers();

    expect(await dispatchCommand(commandIds.settingsOpen, ctx)).toBe(true);
    expect(useShellStore.getState().settingsOverlayStack).toEqual([
      {
        kind: "account",
        initialSectionId: null,
        initialTargetId: null,
      },
    ]);
    expect(useShellStore.getState().settingsOverlayClosing).toBe(false);

    expect(await dispatchCommand(commandIds.dialogClose, ctx)).toBe(true);
    expect(useShellStore.getState().settingsOverlayStack).toHaveLength(1);
    expect(useShellStore.getState().settingsOverlayClosing).toBe(true);

    vi.runAllTimers();
    expect(useShellStore.getState().settingsOverlayStack).toEqual([]);
    expect(useShellStore.getState().settingsOverlayClosing).toBe(false);
  });

  it("toggles the command palette through command dispatch", async () => {
    expect(await dispatchCommand(commandIds.commandPaletteToggle, ctx)).toBe(true);
    expect(useShellStore.getState().commandPaletteOpen).toBe(true);

    expect(await dispatchCommand(commandIds.commandPaletteToggle, ctx)).toBe(true);
    expect(useShellStore.getState().commandPaletteOpen).toBe(false);
  });

  it("closes the command palette before settings through generic dialog close", async () => {
    vi.useFakeTimers();
    expect(await dispatchCommand(commandIds.settingsOpen, ctx)).toBe(true);
    expect(await dispatchCommand(commandIds.commandPaletteToggle, ctx)).toBe(true);

    expect(await dispatchCommand(commandIds.dialogClose, ctx)).toBe(true);
    expect(useShellStore.getState().commandPaletteOpen).toBe(false);
    expect(useShellStore.getState().settingsOverlayStack).toHaveLength(1);
    expect(useShellStore.getState().settingsOverlayClosing).toBe(false);

    expect(await dispatchCommand(commandIds.dialogClose, ctx)).toBe(true);
    expect(useShellStore.getState().settingsOverlayClosing).toBe(true);
  });

  it("returns from account settings to the originating room settings overlay", async () => {
    vi.useFakeTimers();
    const shell = useShellStore.getState();
    shell.openRoomSettings("client-1", "!alice:example.com");
    shell.openSettings("notifications");

    expect(useShellStore.getState().settingsOverlayStack.map((route) => route.kind)).toEqual([
      "room",
      "account",
    ]);

    expect(await dispatchCommand(commandIds.dialogClose, ctx)).toBe(true);
    vi.runAllTimers();

    expect(useShellStore.getState().settingsOverlayStack).toEqual([
      {
        kind: "room",
        clientId: "client-1",
        roomId: "!alice:example.com",
      },
    ]);
    expect(useShellStore.getState().settingsOverlayClosing).toBe(false);
  });

  it("closes direct-room and space settings through the generic dialog command", async () => {
    vi.useFakeTimers();
    const shell = useShellStore.getState();

    shell.openRoomSettings("client-1", "!bob:example.com");
    expect(await dispatchCommand(commandIds.dialogClose, ctx)).toBe(true);
    vi.runAllTimers();
    expect(useShellStore.getState().settingsOverlayStack).toEqual([]);

    useShellStore.getState().openSpaceSettings("client-1", "!space:example.com");
    expect(await dispatchCommand(commandIds.dialogClose, ctx)).toBe(true);
    vi.runAllTimers();
    expect(useShellStore.getState().settingsOverlayStack).toEqual([]);
  });

  it("opens the next unread room from the active room", async () => {
    useRoomStore.setState({
      rooms: [
        makeRoom("!one:example.com", 0),
        makeRoom("!two:example.com", 0),
        makeRoom("!three:example.com", 3),
      ],
      activeRoomId: "!one:example.com",
    });

    expect(await dispatchCommand(commandIds.roomOpenNextUnread, ctx)).toBe(true);
    expect(useRoomStore.getState().activeRoomId).toBe("!three:example.com");
  });

  it("opens Inbox via inbox.open command, closes settings if open, and registers Alt+I shortcut", async () => {
    vi.useFakeTimers();
    useNavigationStore.setState({
      clientId: "client-1",
      destination: { kind: "room", roomId: "!one:example.com", context: { spaceId: null, otherRooms: false } },
      pending: null,
    });
    useShellStore.getState().openSettings();

    expect(await dispatchCommand(commandIds.inboxOpen, ctx)).toBe(true);
    expect(useNavigationStore.getState().pending?.destination).toEqual({ kind: "inbox" });
    vi.runAllTimers();
    expect(useShellStore.getState().settingsOverlayStack).toEqual([]);
    expect(getDefaultShortcuts()).toContainEqual({
      keys: "Alt+I",
      command: commandIds.inboxOpen,
      scope: "global",
    });
  });
});
