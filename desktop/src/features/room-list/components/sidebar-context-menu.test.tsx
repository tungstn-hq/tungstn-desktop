// @vitest-environment happy-dom

import { createElement, Fragment } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomType, type RoomSummary, type SpaceSummary } from "@/core/types";
import { closeContextActionDialog, ContextActionHost, type ContextActionHostProps } from "@/features/context-actions";
import { resetRoomPermissionsCache } from "@/features/permissions";
import { useClientStore } from "@/stores/client-store";
import { useNavigationMemoryStore } from "@/stores/navigation-memory-store";
import { spaceUnreadKey, useNotificationStore } from "@/stores/notification-store";
import { useRoomOrderStore } from "@/stores/room-order-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { Sidebar as SpaceRailSidebar, type SidebarProps } from "./sidebar";

const bridgeMocks = vi.hoisted(() => ({
  getNotificationState: vi.fn(),
  getRoomPermissions: vi.fn(),
  getPreference: vi.fn(),
  getRooms: vi.fn(),
  getSpaces: vi.fn(),
  inviteUser: vi.fn(),
  leaveRoom: vi.fn(),
  setPreference: vi.fn(),
  setSpaceNotificationSetting: vi.fn(),
  railGroups: null as Array<{ parent: SpaceSummary; children: SpaceSummary[] }> | null,
}));

vi.mock("@/core/bridge/preferences", async () => {
  const actual =
    await vi.importActual<typeof import("@/core/bridge/preferences")>(
      "@/core/bridge/preferences",
    );
  return {
    ...actual,
    getPreference: (key: string) => bridgeMocks.getPreference(key),
    setPreference: (key: string, value: unknown) =>
      bridgeMocks.setPreference(key, value),
  };
});

vi.mock("@/core/bridge/rooms", async () => {
  const actual = await vi.importActual<typeof import("@/core/bridge/rooms")>(
    "@/core/bridge/rooms",
  );
  return {
    ...actual,
    getNotificationState: (clientId: string) =>
      bridgeMocks.getNotificationState(clientId),
    getRoomPermissions: (clientId: string, roomId: string) =>
      bridgeMocks.getRoomPermissions(clientId, roomId),
    getRooms: (clientId: string) => bridgeMocks.getRooms(clientId),
    inviteUser: (clientId: string, roomId: string, userId: string) =>
      bridgeMocks.inviteUser(clientId, roomId, userId),
    leaveRoom: (clientId: string, roomId: string) =>
      bridgeMocks.leaveRoom(clientId, roomId),
  };
});

vi.mock("@/core/bridge/spaces", async () => {
  const actual = await vi.importActual<typeof import("@/core/bridge/spaces")>(
    "@/core/bridge/spaces",
  );
  return {
    ...actual,
    getSpaces: (clientId: string) => bridgeMocks.getSpaces(clientId),
    setSpaceNotificationSetting: (clientId: string, spaceId: string, mode: string) =>
      bridgeMocks.setSpaceNotificationSetting(clientId, spaceId, mode),
  };
});

vi.mock("@/features/spaces", async () => {
  const actual = await vi.importActual<typeof import("@/features/spaces")>(
    "@/features/spaces",
  );
  return {
    ...actual,
    useSpaceRailHierarchy: () => ({
      groups: bridgeMocks.railGroups ?? [{ parent: baseSpace({}), children: [] }],
      badge_snapshot: { badges: {home: {unread: 0, highlights: 0}, other_rooms: {unread: 0, highlights: 0},
        has_other_rooms: false, spaces: {}, folders: {}, space_notifications: {}} },
    }),
  };
});

vi.mock("virtua", () => ({
  VList: ({
    children,
    className,
    data,
  }: {
    children: React.ReactNode | ((item: unknown, index: number) => React.ReactElement);
    className?: string;
    data?: ArrayLike<unknown>;
  }) =>
    createElement(
      "div",
      { className },
      typeof children === "function"
        ? Array.from(data ?? []).map((item, index) =>
            createElement(
              "div",
              { key: (item as { key?: string } | null | undefined)?.key ?? index },
              children(item, index),
            ),
          )
        : children,
    ),
}));

const baseRoom = (overrides: Partial<RoomSummary>): RoomSummary => ({
  client_id: "client-1",
  room_id: "!room:example.com",
  display_name: "General",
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
  unread_count: 0,
  highlight_count: 0,
  last_event_timestamp: 1,
  last_event_preview: null,
  push_rule: "Notify",
  member_count: 3,
  ...overrides,
});

const baseSpace = (overrides: Partial<SpaceSummary>): SpaceSummary => ({
  client_id: "client-1",
  space_id: "!space:example.com",
  display_name: "Workspace",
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
  ...overrides,
});

describe("Space rail sidebar context menu", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    bridgeMocks.getNotificationState.mockReset();
    bridgeMocks.getPreference.mockReset();
    bridgeMocks.getRoomPermissions.mockReset();
    bridgeMocks.getRooms.mockReset();
    bridgeMocks.getSpaces.mockReset();
    bridgeMocks.inviteUser.mockReset();
    bridgeMocks.leaveRoom.mockReset();
    bridgeMocks.setPreference.mockReset();
    bridgeMocks.setSpaceNotificationSetting.mockReset();
    bridgeMocks.railGroups = null;
    bridgeMocks.getNotificationState.mockResolvedValue({ rooms: [], spaces: [] });
    bridgeMocks.getPreference.mockResolvedValue(null);
    bridgeMocks.getRoomPermissions.mockResolvedValue({ can_invite: true });
    bridgeMocks.getRooms.mockResolvedValue([]);
    bridgeMocks.getSpaces.mockResolvedValue([]);
    bridgeMocks.inviteUser.mockResolvedValue(undefined);
    bridgeMocks.leaveRoom.mockResolvedValue(undefined);
    bridgeMocks.setPreference.mockResolvedValue(undefined);
    bridgeMocks.setSpaceNotificationSetting.mockResolvedValue({
      client_id: "client-1",
      space_id: "!space:example.com",
      mode: "DontNotify",
      total_rooms: 2,
      updated_rooms: 2,
      unchanged_rooms: 0,
      failed_rooms: 0,
      cancelled: false,
    });
    closeContextActionDialog();
    resetRoomPermissionsCache();
    useNotificationStore.getState().reset();

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    useClientStore.setState({
      isLoggedIn: true,
      clientIds: ["client-1"],
      activeClientId: "client-1",
      homeserverInfo: null,
      isLoading: false,
      isRestoring: false,
      hasRestored: true,
      error: null,
      myProfile: {
        user_id: "@me:example.com",
        device_id: "DEVICE1",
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
    useRoomStore.setState({
      rooms: [baseRoom({ room_id: "!chat:example.com", display_name: "Chat" })],
      activeRoomId: null,
      isLoading: false,
    });
    useSpaceStore.setState({
      spaces: [baseSpace({})],
      activeSpaceId: "!space:example.com",
      activeMetaSpace: null,
      isLoading: false,
    });
    useRoomOrderStore.setState({
      orderBySpace: {},
    });
    useNotificationStore.setState({
      roomUnread: {},
      spaceUnread: {},
    });
    useNavigationMemoryStore.setState({
      lastRoomByScope: {},
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  function renderSidebar(props: SidebarProps = {}, hostProps: ContextActionHostProps = {}) {
    root.render(createElement(
      Fragment,
      null,
      createElement(SpaceRailSidebar, props),
      createElement(ContextActionHost, hostProps),
    ));
  }

  function buttonWithLabel(label: string): HTMLButtonElement | undefined {
    return Array.from(container.querySelectorAll<HTMLButtonElement>("aside button"))
      .find((button) => button.getAttribute("aria-label") === label);
  }

  it("shows the shared space context menu for rail spaces", async () => {
    const onOpenSpaceSettings = vi.fn();
    const onAddToSpaceClick = vi.fn();

    await act(async () => {
      renderSidebar({}, {
        onAddToSpace: onAddToSpaceClick,
        onOpenSpaceSettings,
      });
    });
    await vi.waitFor(() => {
      expect(bridgeMocks.getRoomPermissions).toHaveBeenCalledWith(
        "client-1",
        "!space:example.com",
      );
    });

    const workspaceButton = buttonWithLabel("Workspace");
    expect(workspaceButton).not.toBeUndefined();

    await openContextMenu(workspaceButton!);

    await expectBodyText("Copy Space Address");
    await expectBodyText("Add to Space");
    await expectBodyText("Invite to space");
    await expectBodyText("Space Settings");
    await expectBodyText("Notifications");
    await expectBodyText("Leave Space");

    await act(async () => {
      menuItem("Space Settings")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(onOpenSpaceSettings).toHaveBeenCalledWith(
      expect.objectContaining({ space_id: "!space:example.com" }),
    );

    await openContextMenu(workspaceButton!);
    await act(async () => {
      menuItem("Add to Space")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(onAddToSpaceClick).toHaveBeenCalledWith(
      expect.objectContaining({ space_id: "!space:example.com" }),
    );

    await openContextMenu(workspaceButton!);
    await act(async () => {
      menuItem("Invite to space")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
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
    });

    expect(bridgeMocks.inviteUser).toHaveBeenCalledWith(
      "client-1",
      "!space:example.com",
      "@alice:example.com",
    );
  });

  it("confirms before leaving a rail space", async () => {
    useRoomStore.setState({
      rooms: [baseRoom({ room_id: "!space-room:example.com", display_name: "Space Room" })],
      activeRoomId: "!space-room:example.com",
      isLoading: false,
    });
    useSpaceStore.setState({
      spaces: [baseSpace({})],
      activeSpaceId: "!space:example.com",
      activeMetaSpace: null,
      isLoading: false,
    });

    await act(async () => {
      renderSidebar();
    });

    const workspaceButton = buttonWithLabel("Workspace");
    expect(workspaceButton).not.toBeUndefined();

    await openContextMenu(workspaceButton!);

    const leaveItem = menuItem("Leave Space");
    expect(leaveItem).not.toBeUndefined();
    await act(async () => {
      leaveItem!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await expectBodyText("Leave Workspace?");
    expect(bridgeMocks.leaveRoom).not.toHaveBeenCalled();

    const confirmButton = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent === "Leave Space");
    expect(confirmButton).not.toBeUndefined();

    await act(async () => {
      confirmButton!.click();
    });

    await vi.waitFor(() => {
      expect(bridgeMocks.leaveRoom).toHaveBeenCalledWith("client-1", "!space:example.com");
      expect(bridgeMocks.getRooms).toHaveBeenCalledWith("client-1");
      expect(bridgeMocks.getSpaces).toHaveBeenCalledWith("client-1");
    });
    expect(useSpaceStore.getState().activeSpaceId).toBeNull();
    expect(useRoomStore.getState().activeRoomId).toBeNull();
  });

  it("updates space-wide notifications from the rail space context menu", async () => {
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

    await act(async () => {
      renderSidebar();
    });

    const workspaceButton = buttonWithLabel("Workspace")!;
    await openContextMenu(workspaceButton);

    const notificationsTrigger = menuItem("Notifications");
    expect(notificationsTrigger).not.toBeUndefined();
    expect(notificationsTrigger?.textContent).toContain("Custom");

    await act(async () => {
      notificationsTrigger!.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }),
      );
    });

    await expectBodyText("Custom notifications (2 rooms)");
    const muteOption = Array.from(
      document.body.querySelectorAll<HTMLElement>("[role='menuitemradio']"),
    ).find((entry) => entry.textContent.includes("Mute"));
    expect(muteOption).not.toBeUndefined();

    await act(async () => {
      muteOption!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(bridgeMocks.setSpaceNotificationSetting).toHaveBeenCalledWith(
        "client-1",
        "!space:example.com",
        "DontNotify",
      );
    });
  });

  it("opens space context menu and Notifications submenu when right-clicking a collapsed space folder", async () => {
    const parent = baseSpace({ space_id: "!folder:example.com", display_name: "Engineering" });
    const child = baseSpace({ space_id: "!sub:example.com", display_name: "Backend" });
    bridgeMocks.railGroups = [{ parent, children: [child] }];
    useSpaceStore.setState({ spaces: [parent, child] });
    useNotificationStore.setState({
      spaceNotifications: {
        [spaceUnreadKey("client-1", "!folder:example.com")]: {
          client_id: "client-1",
          space_id: "!folder:example.com",
          unread_count: 0,
          notification_count: 0,
          highlight_count: 0,
          joined_room_count: 3,
          notification_mode: "AllMessages",
          all_default: true,
        },
      },
    });

    await act(async () => {
      renderSidebar();
    });

    const folderTrigger = container.querySelector<HTMLElement>(
      '[data-slot="space-rail-folder-trigger"]',
    );
    expect(folderTrigger).not.toBeNull();
    await openContextMenu(folderTrigger!);

    const notificationsTrigger = menuItem("Notifications");
    expect(notificationsTrigger).not.toBeUndefined();

    await act(async () => {
      notificationsTrigger!.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }),
      );
    });

    const muteOption = Array.from(
      document.body.querySelectorAll<HTMLElement>("[role='menuitemradio']"),
    ).find((entry) => entry.textContent.includes("Mute"));
    expect(muteOption).not.toBeUndefined();

    await act(async () => {
      muteOption!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(bridgeMocks.setSpaceNotificationSetting).toHaveBeenCalledWith(
        "client-1",
        "!folder:example.com",
        "DontNotify",
      );
    });
  });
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
    .find((entry) => entry.textContent.includes(label));
}

async function expectBodyText(text: string): Promise<void> {
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain(text);
  });
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
