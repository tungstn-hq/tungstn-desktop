// @vitest-environment happy-dom

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  baseRoom,
  createRoomListHarness,
  roomListBridgeMocks,
  setInputValue,
  type RoomListTestHarness,
} from "./room-list-test-helpers";
import { RoomType } from "@/core/types";
import { spaceUnreadKey, useNotificationStore } from "@/stores/notification-store";
import { useRoomStore } from "@/stores/room-store";

describe("RoomList room actions", () => {
  let harness: RoomListTestHarness;

  beforeEach(() => {
    harness = createRoomListHarness();
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it("confirms before leaving a room from the sidebar context menu", async () => {
    const remainingRoom = baseRoom({
      room_id: "!voice:example.com",
      display_name: "Voice Lounge",
      room_type: RoomType.VoipRoom,
    });
    roomListBridgeMocks.getRooms.mockResolvedValue([remainingRoom]);
    roomListBridgeMocks.getSpaces.mockResolvedValue([]);
    useRoomStore.setState({ activeRoomId: "!chat:example.com" });

    await act(async () => {
      harness.renderRoomList();
    });

    const chatButton = roomButton("Chat");
    expect(chatButton).not.toBeUndefined();

    await openContextMenu(chatButton!);

    await expectBodyText("Leave Room");
    const leaveItem = menuItem("Leave Room");
    expect(leaveItem).not.toBeUndefined();

    await act(async () => {
      leaveItem!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await expectBodyText("Leave Chat?");
    expect(roomListBridgeMocks.leaveRoom).not.toHaveBeenCalled();

    const confirmButton = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button"))
      .find((entry) => entry.textContent === "Leave Room");
    expect(confirmButton).not.toBeUndefined();

    await act(async () => {
      confirmButton!.click();
    });

    await viWaitFor(() => {
      expect(roomListBridgeMocks.leaveRoom).toHaveBeenCalledWith(
        "client-1",
        "!chat:example.com",
      );
      expect(roomListBridgeMocks.getRooms).toHaveBeenCalledWith("client-1");
      expect(roomListBridgeMocks.getSpaces).toHaveBeenCalledWith("client-1");
    });
    expect(useRoomStore.getState().activeRoomId).toBeNull();
  });

  it("hides the invite context action when inviting is not allowed", async () => {
    useRoomStore.setState((state) => ({
      rooms: state.rooms.map((room) =>
        room.room_id === "!chat:example.com"
          ? { ...room, can_invite: false }
          : room,
      ),
    }));

    await act(async () => {
      harness.renderRoomList();
    });

    const chatButton = roomButton("Chat");
    expect(chatButton).not.toBeUndefined();

    await openContextMenu(chatButton!);

    await expectBodyText("Leave Room");
    expect(document.body.textContent).not.toContain("Invite to room");
  });

  it("opens the invite dialog for a right-clicked room when inviting is allowed", async () => {
    await act(async () => {
      harness.renderRoomList();
    });

    const chatButton = roomButton("Chat");
    expect(chatButton).not.toBeUndefined();

    await openContextMenu(chatButton!);

    await expectBodyText("Invite to room");
    const inviteItem = menuItem("Invite to room");
    expect(inviteItem).not.toBeUndefined();

    await act(async () => {
      inviteItem!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await expectBodyText("Invite people to Chat");

    const input = document.body.querySelector<HTMLInputElement>("#invite-user-id");
    expect(input).not.toBeNull();
    await act(async () => {
      setInputValue(input!, "@alice:example.com");
    });

    const form = document.body.querySelector<HTMLFormElement>("form");
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(roomListBridgeMocks.inviteUser).toHaveBeenCalledWith(
      "client-1",
      "!chat:example.com",
      "@alice:example.com",
    );
  });

  it("routes room settings through the global context action host", async () => {
    const onOpenRoomSettings = vi.fn();

    await act(async () => {
      harness.renderRoomList({}, { onOpenRoomSettings });
    });

    const chatButton = roomButton("Chat");
    expect(chatButton).not.toBeUndefined();

    await openContextMenu(chatButton!);

    await expectBodyText("Copy Room Address");
    await expectBodyText("Edit Room");
    await expectBodyText("Notifications");

    await act(async () => {
      menuItem("Edit Room")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(onOpenRoomSettings).toHaveBeenCalledWith(
      expect.objectContaining({ room_id: "!chat:example.com" }),
    );
  });

  it("updates room notifications from the room context menu", async () => {
    await act(async () => {
      harness.renderRoomList();
    });

    const chatButton = roomButton("Chat");
    expect(chatButton).not.toBeUndefined();

    await openContextMenu(chatButton!);

    const notificationsTrigger = menuItem("Notifications");
    expect(notificationsTrigger).not.toBeUndefined();

    await act(async () => {
      notificationsTrigger!.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }),
      );
    });

    await expectBodyText("Mute");
    const muteItem = radioMenuItem("Mute");
    expect(muteItem).not.toBeUndefined();

    await act(async () => {
      muteItem!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await viWaitFor(() => {
      expect(roomListBridgeMocks.setRoomNotificationSetting).toHaveBeenCalledWith(
        "client-1",
        "!chat:example.com",
        "DontNotify",
      );
      expect(roomListBridgeMocks.getRooms).toHaveBeenCalledWith("client-1");
      expect(roomListBridgeMocks.getNotificationState).toHaveBeenCalledWith("client-1");
    });
    expect(roomListBridgeMocks.getSpaces).not.toHaveBeenCalled();
  });

  it("opens the invite dialog for a right-clicked active space when inviting is allowed", async () => {
    await act(async () => {
      harness.renderRoomList();
    });

    await viWaitFor(() => {
      expect(roomListBridgeMocks.getRoomPermissions).toHaveBeenCalledWith(
        "client-1",
        "!space:example.com",
      );
    });

    const workspaceButton = harness.container.querySelector<HTMLButtonElement>('button[aria-label="Open Workspace"]')!;
    await act(async () => workspaceButton.focus());
    await viWaitFor(() => {
      const hint = document.getElementById(workspaceButton.getAttribute("aria-describedby") ?? "");
      expect(hint?.textContent).toBe("Open Workspace");
    });
    await openContextMenu(workspaceButton);

    await expectBodyText("Invite to space");
    const inviteItem = menuItem("Invite to space");
    expect(inviteItem).not.toBeUndefined();

    await act(async () => {
      inviteItem!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await expectBodyText("Invite people to Workspace");

    const input = document.body.querySelector<HTMLInputElement>("#invite-user-id");
    expect(input).not.toBeNull();
    await act(async () => {
      setInputValue(input!, "@alice:example.com");
    });

    const form = document.body.querySelector<HTMLFormElement>("form");
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(roomListBridgeMocks.inviteUser).toHaveBeenCalledWith(
      "client-1",
      "!space:example.com",
      "@alice:example.com",
    );
  });

  it("keeps the invite context action stable across room-list metadata updates", async () => {
    await act(async () => {
      harness.renderRoomList();
    });

    const chatButton = roomButton("Chat");
    expect(chatButton).not.toBeUndefined();

    await openContextMenu(chatButton!);
    await expectBodyText("Invite to room");

    await act(async () => {
      useRoomStore.setState((state) => ({
        rooms: state.rooms.map((room) =>
          room.room_id === "!chat:example.com"
            ? {
                ...room,
                unread_count: room.unread_count + 1,
                last_event_timestamp: Date.now(),
              }
            : room,
        ),
      }));
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain("Invite to room");
  });

  it("shows BellOff in SpaceHeader only when the active space is uniformly Muted and never renders room-row mute icons", async () => {
    useRoomStore.setState((state) => ({
      rooms: state.rooms.map((room) =>
        room.room_id === "!chat:example.com"
          ? { ...room, push_rule: "DontNotify" }
          : room,
      ),
    }));

    await act(async () => {
      harness.renderRoomList();
    });
    expect(harness.container.querySelector('[data-slot="space-header-muted-icon"]')).toBeNull();
    expect(harness.container.querySelector('[data-slot="room-muted-icon"]')).toBeNull();

    await act(async () => {
      useNotificationStore.setState({
        spaceNotifications: {
          [spaceUnreadKey("client-1", "!space:example.com")]: {
            client_id: "client-1",
            space_id: "!space:example.com",
            unread_count: 0,
            notification_count: 0,
            highlight_count: 0,
            joined_room_count: 2,
            notification_mode: "Muted",
            all_default: false,
          },
        },
      });
    });
    expect(harness.container.querySelector('[data-slot="space-header-muted-icon"]')).not.toBeNull();
    expect(harness.container.querySelector('[data-slot="room-muted-icon"]')).toBeNull();

    await act(async () => {
      useNotificationStore.setState({
        spaceNotifications: {
          [spaceUnreadKey("client-1", "!space:example.com")]: {
            client_id: "client-1",
            space_id: "!space:example.com",
            unread_count: 0,
            notification_count: 0,
            highlight_count: 0,
            joined_room_count: 2,
            notification_mode: "Mixed",
            all_default: false,
          },
        },
      });
    });
    expect(harness.container.querySelector('[data-slot="space-header-muted-icon"]')).toBeNull();
    expect(harness.container.querySelector('[data-slot="room-muted-icon"]')).toBeNull();
  });

  function roomButton(label: string): HTMLButtonElement | undefined {
    return Array.from(harness.container.querySelectorAll<HTMLButtonElement>("button"))
      .find((entry) => entry.textContent?.includes(label));
  }
});

async function openContextMenu(target: HTMLElement): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true,
      button: 2,
      clientX: 12,
      clientY: 12,
    }));
  });
}

function menuItem(label: string): HTMLElement | undefined {
  return Array.from(document.body.querySelectorAll<HTMLElement>("[role='menuitem']"))
    .find((entry) => entry.textContent?.includes(label));
}

function radioMenuItem(label: string): HTMLElement | undefined {
  return Array.from(document.body.querySelectorAll<HTMLElement>("[role='menuitemradio']"))
    .find((entry) => entry.textContent?.includes(label));
}

async function expectBodyText(text: string): Promise<void> {
  await viWaitFor(() => {
    expect(document.body.textContent).toContain(text);
  });
}

async function viWaitFor(assertion: () => void): Promise<void> {
  const { vi } = await import("vitest");
  await vi.waitFor(assertion);
}
