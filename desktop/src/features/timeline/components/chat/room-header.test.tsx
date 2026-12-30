// @vitest-environment happy-dom

import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { launchRoom } from "@/test/launch-fixtures";
import { searchMessagesCommand } from "../../commands/search-messages-command";
import { RoomHeader } from "./room-header";

const roomBridgeMocks = vi.hoisted(() => ({
  setRoomNotificationSetting: vi.fn(),
  getRooms: vi.fn(),
  getNotificationState: vi.fn(),
  getSpaces: vi.fn(),
  getSpaceRoomFilters: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", async () => {
  const actual = await vi.importActual<typeof import("@/core/bridge/rooms")>(
    "@/core/bridge/rooms",
  );
  return {
    ...actual,
    getRooms: roomBridgeMocks.getRooms,
    getNotificationState: roomBridgeMocks.getNotificationState,
    setRoomNotificationSetting: roomBridgeMocks.setRoomNotificationSetting,
  };
});

vi.mock("@/core/bridge/spaces", async () => {
  const actual = await vi.importActual<typeof import("@/core/bridge/spaces")>(
    "@/core/bridge/spaces",
  );
  return {
    ...actual,
    getSpaces: roomBridgeMocks.getSpaces,
    getSpaceRoomFilters: roomBridgeMocks.getSpaceRoomFilters,
  };
});

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, options?: { defaultValue?: string; count?: number }) => {
      const value = options?.defaultValue ?? _key;
      return options?.count === undefined ? value : value.replace("{{count}}", String(options.count));
    },
  }),
}));

describe("RoomHeader voice-panel variant", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    roomBridgeMocks.setRoomNotificationSetting.mockReset().mockResolvedValue(undefined);
    roomBridgeMocks.getRooms.mockReset().mockResolvedValue([]);
    roomBridgeMocks.getNotificationState.mockReset().mockResolvedValue({ rooms: [], spaces: [] });
    roomBridgeMocks.getSpaces.mockReset().mockResolvedValue([]);
    roomBridgeMocks.getSpaceRoomFilters.mockReset().mockResolvedValue([]);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("renders a compact side-panel header with expandable inline search and close control", async () => {
    const onClosePanel = vi.fn();
    const onSearchClose = vi.fn();
    const onToggleMembers = vi.fn();
    const room = launchRoom({
      client_id: "alice",
      room_id: "!voice:fixture",
      display_name: "Very Long Voice Room Name",
      topic: "Weekly standup notes",
      is_encrypted: true,
    });

    await act(async () => {
      root.render(
        <div data-room-main="">
          <RoomHeader
            room={room}
            variant="voice-panel"
            showMembers={false}
            searchActive={false}
            searchQuery=""
            onToggleMembers={onToggleMembers}
            onOpenSettings={vi.fn()}
            onClosePanel={onClosePanel}
            onSearchQueryChange={vi.fn()}
            onSearchSubmit={vi.fn()}
            onSearchClose={onSearchClose}
            pins={{ open: false, button: createRef<HTMLButtonElement>(), toggle: vi.fn() }}
            threads={{ open: false, button: createRef<HTMLButtonElement>(), toggle: vi.fn(), unreadCount: 2, hasMention: false }}
          />
        </div>,
      );
    });

    expect(container.querySelector("h2")?.textContent).toBe("Chat");
    expect(container.textContent).toContain("Weekly standup notes");
    expect(container.querySelector('[aria-label="End-to-end encrypted room"]')).not.toBeNull();
    expect(container.querySelector('input[data-command-target="message-search"]')).toBeNull();

    // Command shortcut expands the compact search trigger into the inline search field.
    const ctx = { source: "keyboard" as const, activeRoomId: room.room_id, target: null };
    expect(searchMessagesCommand.canRun?.(ctx)).toBe(true);
    await act(async () => {
      await searchMessagesCommand.run(ctx);
    });

    expect(container.querySelector('input[data-command-target="message-search"]')).not.toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Close search"]')!.click();
    });

    expect(onSearchClose).toHaveBeenCalledOnce();
    expect(container.querySelector('input[data-command-target="message-search"]')).toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Hide chat"]')!.click();
    });

    expect(onClosePanel).toHaveBeenCalledOnce();
  });

  it("disables the 1:1 DM call button with a permission message when voice join is denied", async () => {
    const onCallClick = vi.fn();
    const room = launchRoom({
      client_id: "alice",
      room_id: "!dm:fixture",
      display_name: "Bob",
      is_direct: true,
      member_count: 2,
    });

    await act(async () => {
      root.render(
        <RoomHeader
          room={room}
          showMembers={false}
          searchActive={false}
          searchQuery=""
          onToggleMembers={vi.fn()}
          onOpenSettings={vi.fn()}
          onSearchQueryChange={vi.fn()}
          onSearchSubmit={vi.fn()}
          onSearchClose={vi.fn()}
          voiceCallControls={{
            active: false,
            disabled: true,
            permissionDenied: true,
            onClick: onCallClick,
          }}
        />,
      );
    });

    const callButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Your role does not have permission to join voice in this room."]',
    );
    expect(callButton).not.toBeNull();
    expect(callButton?.disabled).toBe(true);
    await act(async () => {
      callButton?.click();
    });
    expect(onCallClick).not.toHaveBeenCalled();
  });

  it("renders a room notification bell button next to the member list button and updates room notification settings", async () => {
    const room = launchRoom({
      client_id: "alice",
      room_id: "!chat:fixture",
      display_name: "General",
      push_rule: "DontNotify",
      membership: "Joined",
    });

    await act(async () => {
      root.render(
        <RoomHeader
          room={room}
          showMembers={false}
          searchActive={false}
          searchQuery=""
          onToggleMembers={vi.fn()}
          onOpenSettings={vi.fn()}
          onSearchQueryChange={vi.fn()}
          onSearchSubmit={vi.fn()}
          onSearchClose={vi.fn()}
        />,
      );
    });

    const notifButton = container.querySelector<HTMLButtonElement>(
      'button[data-slot="room-header-notifications-button"]',
    );
    const membersButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Toggle member list"]',
    );
    expect(notifButton).not.toBeNull();
    expect(membersButton).not.toBeNull();
    expect(notifButton?.getAttribute("aria-label")).toBe("Notifications: Muted");
    expect(notifButton?.querySelector("svg")?.getAttribute("class")).toContain("lucide-bell-off");
    expect(notifButton?.nextElementSibling).toBe(membersButton);

    await act(async () => {
      notifButton!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    });

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Mentions only");
      expect(document.body.textContent).toContain("Use default");
    });

    const mentionsItem = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
    ).find((entry) => entry.textContent?.includes("Mentions only"));
    expect(mentionsItem).not.toBeUndefined();

    await act(async () => {
      mentionsItem!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.setRoomNotificationSetting).toHaveBeenCalledWith(
        "alice",
        "!chat:fixture",
        "MentionsOnly",
      );
    });

    // Invited rooms omit the notification button, while pins and threads buttons still render stably.
    await act(async () => {
      root.render(
        <RoomHeader
          room={launchRoom({
            client_id: "alice",
            room_id: "!invited:fixture",
            display_name: "Invite",
            membership: "Invited",
          })}
          showMembers={false}
          searchActive={false}
          searchQuery=""
          onToggleMembers={vi.fn()}
          onOpenSettings={vi.fn()}
          onSearchQueryChange={vi.fn()}
          onSearchSubmit={vi.fn()}
          onSearchClose={vi.fn()}
        />,
      );
    });
    expect(container.querySelector('[data-slot="room-header-notifications-button"]')).toBeNull();
    const pinsButton = container.querySelector<HTMLButtonElement>('button[aria-label="Pinned messages"]');
    const threadsButton = container.querySelector<HTMLButtonElement>('button[aria-label="Threads"]');
    expect(pinsButton).not.toBeNull();
    expect(threadsButton).not.toBeNull();
    expect(pinsButton?.disabled).toBe(true);
    expect(threadsButton?.disabled).toBe(true);
  });
});
