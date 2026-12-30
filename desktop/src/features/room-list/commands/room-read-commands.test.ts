// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { commandIds } from "@/core/commands/ids";
import { launchRoom } from "@/test/launch-fixtures";
import { useClientStore } from "@/stores/client-store";
import { useNotificationStore } from "@/stores/notification-store";
import { useRoomStore } from "@/stores/room-store";
import { markRoomAsReadCommand } from "./mark-room-as-read-command";
import { openNextUnreadRoomCommand } from "./open-next-unread-room-command";

const mocks = vi.hoisted(() => ({
  markRoomAsRead: vi.fn(async () => {}),
  getPreference: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", async (original) => ({
  ...await original<typeof import("@/core/bridge/rooms")>(),
  markRoomAsRead: mocks.markRoomAsRead,
}));

vi.mock("@/core/bridge/preferences", () => ({
  getPreference: mocks.getPreference,
}));

describe("room read/unread commands", () => {
  beforeEach(() => {
    mocks.markRoomAsRead.mockReset().mockResolvedValue(undefined);
    mocks.getPreference.mockReset().mockResolvedValue(null);
    useClientStore.setState({ activeClientId: "c1", clientIds: ["c1", "c2"] });
    useNotificationStore.setState({ roomUnread: {} });
    useRoomStore.setState({ rooms: [], activeRoomId: null, hasInitialized: true });
  });

  it("includes rooms with is_marked_unread === true in openNextUnreadRoomCommand", () => {
    const roomA = launchRoom({ room_id: "!a:example.org", unread_count: 0, highlight_count: 0 });
    const roomB = launchRoom({
      room_id: "!b:example.org",
      unread_count: 0,
      highlight_count: 0,
      is_marked_unread: true,
    });
    const setActiveRoom = vi.fn();
    useRoomStore.setState({
      rooms: [roomA, roomB],
      activeRoomId: roomA.room_id,
      setActiveRoom,
    });

    const ctx = { source: "command-palette" as const, activeRoomId: roomA.room_id, target: null };
    expect(openNextUnreadRoomCommand.canRun?.(ctx)).toBe(true);
    openNextUnreadRoomCommand.run(ctx);
    expect(setActiveRoom).toHaveBeenCalledWith(roomB.room_id);
  });

  it("skips DontNotify and passive MentionsOnly rooms in openNextUnreadRoomCommand", () => {
    const active = launchRoom({ room_id: "!active:example.org", unread_count: 0, highlight_count: 0 });
    const muted = launchRoom({
      room_id: "!muted:example.org",
      unread_count: 5,
      highlight_count: 2,
      is_marked_unread: true,
      push_rule: "DontNotify",
    });
    const passiveMentions = launchRoom({
      room_id: "!mentions-passive:example.org",
      unread_count: 6,
      highlight_count: 0,
      is_marked_unread: false,
      push_rule: "MentionsOnly",
    });
    const highlightedMentions = launchRoom({
      room_id: "!mentions-hl:example.org",
      unread_count: 6,
      highlight_count: 1,
      push_rule: "MentionsOnly",
    });
    const markedMentions = launchRoom({
      room_id: "!mentions-marked:example.org",
      unread_count: 0,
      highlight_count: 0,
      is_marked_unread: true,
      push_rule: "MentionsOnly",
    });
    const setActiveRoom = vi.fn();
    const ctx = { source: "command-palette" as const, activeRoomId: active.room_id, target: null };

    // Only muted and passive MentionsOnly rooms -> nothing to jump to.
    useRoomStore.setState({
      rooms: [active, muted, passiveMentions],
      activeRoomId: active.room_id,
      setActiveRoom,
    });
    expect(openNextUnreadRoomCommand.canRun?.(ctx)).toBe(false);

    // MentionsOnly with highlight -> jumps there, skipping muted and passive MentionsOnly.
    useRoomStore.setState({
      rooms: [active, muted, passiveMentions, highlightedMentions],
      activeRoomId: active.room_id,
      setActiveRoom,
    });
    expect(openNextUnreadRoomCommand.canRun?.(ctx)).toBe(true);
    openNextUnreadRoomCommand.run(ctx);
    expect(setActiveRoom).toHaveBeenCalledWith(highlightedMentions.room_id);

    // MentionsOnly explicitly marked unread -> jumps there too.
    setActiveRoom.mockClear();
    useRoomStore.setState({
      rooms: [active, muted, passiveMentions, markedMentions],
      activeRoomId: active.room_id,
      setActiveRoom,
    });
    expect(openNextUnreadRoomCommand.canRun?.(ctx)).toBe(true);
    openNextUnreadRoomCommand.run(ctx);
    expect(setActiveRoom).toHaveBeenCalledWith(markedMentions.room_id);
  });

  it("registers room.markAsRead and honors account.privacy.read_receipts when invoked", async () => {
    const joinedRoom = launchRoom({ client_id: "c1", room_id: "!active:example.org", membership: "Joined" });
    const invitedRoom = launchRoom({ client_id: "c1", room_id: "!invite:example.org", membership: "Invited" });
    const ctx = { source: "command-palette" as const, activeRoomId: null, target: null };

    expect(markRoomAsReadCommand.id).toBe(commandIds.roomMarkAsRead);

    // No active room -> cannot run.
    expect(markRoomAsReadCommand.canRun?.(ctx)).toBe(false);

    // Invited active room -> cannot run.
    useRoomStore.setState({ rooms: [joinedRoom, invitedRoom], activeRoomId: invitedRoom.room_id });
    expect(markRoomAsReadCommand.canRun?.({ ...ctx, activeRoomId: invitedRoom.room_id })).toBe(false);

    // Joined active room with read_receipts disabled -> sends m.read.private.
    useRoomStore.setState({ rooms: [joinedRoom, invitedRoom], activeRoomId: joinedRoom.room_id });
    expect(markRoomAsReadCommand.canRun?.({ ...ctx, activeRoomId: joinedRoom.room_id })).toBe(true);
    mocks.getPreference.mockResolvedValueOnce(false);
    await markRoomAsReadCommand.run({ ...ctx, activeRoomId: joinedRoom.room_id });
    expect(mocks.markRoomAsRead).toHaveBeenCalledWith("c1", "!active:example.org", "m.read.private");

    // Joined active room with read_receipts enabled -> sends m.read.
    mocks.getPreference.mockResolvedValueOnce(true);
    await markRoomAsReadCommand.run({ ...ctx, activeRoomId: joinedRoom.room_id });
    expect(mocks.markRoomAsRead).toHaveBeenLastCalledWith("c1", "!active:example.org", "m.read");

    // Multi-account disambiguation: same room_id across two accounts uses activeClientId.
    const sharedRoomAccountA = launchRoom({
      client_id: "c1",
      room_id: "!shared:example.org",
      membership: "Invited",
    });
    const sharedRoomAccountB = launchRoom({
      client_id: "c2",
      room_id: "!shared:example.org",
      membership: "Joined",
    });
    useRoomStore.setState({
      rooms: [sharedRoomAccountA, sharedRoomAccountB],
      activeRoomId: "!shared:example.org",
    });
    useClientStore.setState({ activeClientId: "c1" });
    expect(markRoomAsReadCommand.canRun?.({ ...ctx, activeRoomId: "!shared:example.org" })).toBe(false);

    useClientStore.setState({ activeClientId: "c2" });
    expect(markRoomAsReadCommand.canRun?.({ ...ctx, activeRoomId: "!shared:example.org" })).toBe(true);
    mocks.getPreference.mockResolvedValueOnce(true);
    await markRoomAsReadCommand.run({ ...ctx, activeRoomId: "!shared:example.org" });
    expect(mocks.markRoomAsRead).toHaveBeenLastCalledWith("c2", "!shared:example.org", "m.read");
  });
});
