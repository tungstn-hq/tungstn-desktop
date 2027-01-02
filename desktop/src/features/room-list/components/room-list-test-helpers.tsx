import { createElement, Fragment, type ReactElement, type ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";

const bridgeMocks = vi.hoisted(() => ({
  getNotificationState: vi.fn(),
  getRooms: vi.fn(),
  getRoomMembers: vi.fn(),
  getRoomPermissions: vi.fn(),
  getRoomVoiceParticipants: vi.fn(),
  getSpaces: vi.fn(),
  inviteUser: vi.fn(),
  getPreference: vi.fn(),
  leaveRoom: vi.fn(),
  onCoreEvent: vi.fn((_callback: (event: unknown) => void) => () => undefined),
  setPreference: vi.fn(),
  setRoomNotificationSetting: vi.fn(),
}));

vi.mock("@/core/bridge/events", async () => {
  const actual = await vi.importActual<typeof import("@/core/bridge/events")>(
    "@/core/bridge/events",
  );
  return {
    ...actual,
    onCoreEvent: (callback: (event: unknown) => void) =>
      bridgeMocks.onCoreEvent(callback),
  };
});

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
    getRooms: (clientId: string) => bridgeMocks.getRooms(clientId),
    getRoomMembers: (clientId: string, roomId: string) =>
      bridgeMocks.getRoomMembers(clientId, roomId),
    getRoomPermissions: (clientId: string, roomId: string) =>
      bridgeMocks.getRoomPermissions(clientId, roomId),
    getRoomVoiceParticipants: (clientId: string, roomId: string) =>
      bridgeMocks.getRoomVoiceParticipants(clientId, roomId),
    inviteUser: (clientId: string, roomId: string, userId: string) =>
      bridgeMocks.inviteUser(clientId, roomId, userId),
    leaveRoom: (clientId: string, roomId: string) =>
      bridgeMocks.leaveRoom(clientId, roomId),
    setRoomNotificationSetting: (clientId: string, roomId: string, mode: string) =>
      bridgeMocks.setRoomNotificationSetting(clientId, roomId, mode),
  };
});

vi.mock("@/core/bridge/spaces", async () => {
  const actual = await vi.importActual<typeof import("@/core/bridge/spaces")>(
    "@/core/bridge/spaces",
  );
  return {
    ...actual,
    getSpaces: (clientId: string) => bridgeMocks.getSpaces(clientId),
  };
});

vi.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: ({
    children,
    className,
  }: {
    children: ReactNode;
    className?: string;
  }) => createElement("div", { className }, children),
}));

vi.mock("virtua", () => ({
  VList: ({
    children,
    className,
    data,
  }: {
    children: ReactNode | ((item: unknown, index: number) => ReactElement);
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

import { RoomType, type RoomSummary, type SpaceSummary } from "@/core/types";
import { SidebarProvider } from "@/components/ui/sidebar";
import { closeContextActionDialog, ContextActionHost, type ContextActionHostProps } from "@/features/context-actions";
import { clearDirectRoomPartnerCache } from "@/features/direct-messages";
import { resetRoomPermissionsCache } from "@/features/permissions";
import { type VoiceSession, useVoiceStore } from "@/features/voice";
import { UserInfoPopoverProvider } from "@/features/user-info-popover";
import { useClientStore } from "@/stores/client-store";
import { useNavigationMemoryStore } from "@/stores/navigation-memory-store";
import { useNotificationStore } from "@/stores/notification-store";
import { useRoomOrderStore } from "@/stores/room-order-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { RoomList, type RoomListProps } from "./room-list";

export { bridgeMocks as roomListBridgeMocks };

export const baseRoom = (overrides: Partial<RoomSummary>): RoomSummary => ({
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

export const baseSpace = (overrides: Partial<SpaceSummary>): SpaceSummary => ({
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
    successor_room_id: null,
    successor_reason: null,
  },
  membership: "Joined",
  ...overrides,
});

export interface RoomListTestHarness {
  container: HTMLDivElement;
  root: Root;
  cleanup: () => Promise<void>;
  renderRoomList: (props?: RoomListProps, hostProps?: ContextActionHostProps) => void;
}

export function createRoomListHarness(): RoomListTestHarness {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetRoomListBridgeMocks();
  clearDirectRoomPartnerCache();
  closeContextActionDialog();
  resetRoomPermissionsCache();

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  useRoomStore.setState({
    rooms: [
      baseRoom({ room_id: "!chat:example.com", display_name: "Chat" }),
      baseRoom({
        room_id: "!voice:example.com",
        display_name: "Voice Lounge",
        room_type: RoomType.VoipRoom,
      }),
    ],
    activeRoomId: null,
    isLoading: false,
  });
  useSpaceStore.setState({
    spaces: [baseSpace({})],
    roomFilters: [{
      client_id: "client-1",
      space_id: "!space:example.com",
      room_ids: ["!chat:example.com", "!voice:example.com"],
    }],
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
    pendingRoomNotifications: {},
  });
  useNavigationMemoryStore.setState({
    lastRoomByScope: {},
  });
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
      avatar_url: "mxc://example.com/my-avatar",
      profile_status: null,
      profile_bio: null,
      username_style: null,
      username_style_state: "absent",
      banner_url: null,
      member_card_background: null,
      member_card_background_state: "absent",
    },
  });
  useVoiceStore.setState({
    joinState: { status: "uninitialized" },
    joinRoom: vi.fn().mockResolvedValue(undefined),
  });

  return {
    container,
    root,
    cleanup: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
    renderRoomList: (props = {}, hostProps = {}) => {
      root.render(
        createElement(
          Fragment,
          null,
          createElement(
            SidebarProvider,
            null,
            createElement(
              UserInfoPopoverProvider,
              null,
              createElement(RoomList, props),
            ),
          ),
          createElement(ContextActionHost, hostProps),
        ),
      );
    },
  };
}

export function joinedVoiceState(roomId = "!voice:example.com"): {
  status: "success";
  data: VoiceSession;
} {
  return {
    status: "success" as const,
    data: {
      sessionId: "session-1",
      roomId,
      clientId: "client-1",
      liveKitServerUrl: "wss://livekit.example.com",
      isMuted: false,
      isDeafened: false,
      isPushToTalkEnabled: false,
      isPushToTalkActive: false,
      isTransmitting: false,
      e2eeRequired: true,
      e2eeEnabled: true,
      e2eeSetup: true,
      e2eeKeyId: "key-1",
      e2eeAuthority: null,
      e2eeVerificationRequired: false,
      e2eeError: null,
      participants: ["@me:example.com:DEVICE1"],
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
    },
  };
}

export async function waitForVoiceRoomEffects(): Promise<void> {
  await vi.waitFor(() => {
    expect(bridgeMocks.getRoomVoiceParticipants.mock.calls.length).toBeGreaterThan(0);
  });
}

export function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function resetRoomListBridgeMocks(): void {
  bridgeMocks.getNotificationState.mockReset();
  bridgeMocks.getRooms.mockReset();
  bridgeMocks.getRoomMembers.mockReset();
  bridgeMocks.getRoomPermissions.mockReset();
  bridgeMocks.getRoomVoiceParticipants.mockReset();
  bridgeMocks.getSpaces.mockReset();
  bridgeMocks.inviteUser.mockReset();
  bridgeMocks.getPreference.mockReset();
  bridgeMocks.leaveRoom.mockReset();
  bridgeMocks.onCoreEvent.mockReset();
  bridgeMocks.setPreference.mockReset();
  bridgeMocks.setRoomNotificationSetting.mockReset();
  bridgeMocks.getNotificationState.mockResolvedValue({ rooms: [], spaces: [] });
  bridgeMocks.getRooms.mockResolvedValue([]);
  bridgeMocks.getRoomPermissions.mockResolvedValue({ can_invite: true, can_join_voice: true });
  bridgeMocks.getRoomVoiceParticipants.mockResolvedValue([]);
  bridgeMocks.getSpaces.mockResolvedValue([]);
  bridgeMocks.inviteUser.mockResolvedValue(undefined);
  bridgeMocks.getPreference.mockResolvedValue(null);
  bridgeMocks.leaveRoom.mockResolvedValue(undefined);
  bridgeMocks.onCoreEvent.mockReturnValue(() => undefined);
  bridgeMocks.setPreference.mockResolvedValue(undefined);
  bridgeMocks.setRoomNotificationSetting.mockResolvedValue(undefined);
  closeContextActionDialog();
  resetRoomPermissionsCache();
}
