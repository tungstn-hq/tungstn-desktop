// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomType, type Permissions, type RoomKnockRequests, type RoomSummary } from "@/core/types";
import type { RoomSettingsContext } from "../../context/room-settings-context";
import { RoomPeopleSettingsTab } from "./room-people-settings-tab";

const roomBridgeMocks = vi.hoisted(() => ({
  acceptKnockRequest: vi.fn(),
  banKnockRequest: vi.fn(),
  declineKnockRequest: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
  acceptKnockRequest: (clientId: string, roomId: string, userId: string) =>
    roomBridgeMocks.acceptKnockRequest(clientId, roomId, userId),
  banKnockRequest: (clientId: string, roomId: string, userId: string) =>
    roomBridgeMocks.banKnockRequest(clientId, roomId, userId),
  declineKnockRequest: (clientId: string, roomId: string, userId: string) =>
    roomBridgeMocks.declineKnockRequest(clientId, roomId, userId),
}));

describe("RoomPeopleSettingsTab", () => {
  let container: HTMLDivElement;
  let root: Root;
  let reloadKnockRequestsMock: ReturnType<typeof vi.fn<() => Promise<void>>>;
  let reloadRoomMock: ReturnType<typeof vi.fn<() => Promise<void>>>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    reloadKnockRequestsMock = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    reloadRoomMock = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    roomBridgeMocks.acceptKnockRequest.mockReset();
    roomBridgeMocks.banKnockRequest.mockReset();
    roomBridgeMocks.declineKnockRequest.mockReset();
    roomBridgeMocks.acceptKnockRequest.mockResolvedValue(undefined);
    roomBridgeMocks.banKnockRequest.mockResolvedValue(undefined);
    roomBridgeMocks.declineKnockRequest.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("accepts pending access requests through the room bridge", async () => {
    await act(async () => {
      root.render(createElement(RoomPeopleSettingsTab, makeContext()));
    });

    expect(container.textContent).not.toContain("Access Requests");

    await act(async () => {
      getButtonByLabel("Accept request")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.acceptKnockRequest).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "@requester:example.org",
      );
    });
    expect(reloadRoomMock).toHaveBeenCalled();
    expect(reloadKnockRequestsMock).toHaveBeenCalled();
  });

  function makeContext(): RoomSettingsContext {
    return {
      capabilities: {
        roomVersions: null,
      },
      close: vi.fn(),
      bridgeState: null,
      bridgeStateError: null,
      isLoadingBridgeState: false,
      isLoadingKnockRequests: false,
      isLoadingPollHistoryState: false,
      knockRequests: makeKnockRequests(),
      knockRequestsError: null,
      openGlobalNotificationSettings: vi.fn(),
      permissions: makePermissions(),
      pollHistoryState: null,
      pollHistoryStateError: null,
      preferences: {
        developerMode: false,
      },
      reloadBridgeState: async () => undefined,
      reloadKnockRequests: async () => {
        await reloadKnockRequestsMock();
      },
      reloadPermissions: async () => undefined,
      reloadPollHistoryState: async () => undefined,
      reloadRoom: async () => {
        await reloadRoomMock();
      },
      reloadSpaces: async () => undefined,
      room: makeRoom(),
    };
  }

  function getButtonByLabel(label: string): HTMLButtonElement | null {
    return container.querySelector<HTMLButtonElement>(`button[aria-label='${label}']`);
  }
});

function makeKnockRequests(): RoomKnockRequests {
  return {
    can_accept: true,
    can_ban: true,
    can_decline: true,
    requests: [
      {
        avatar_url: null,
        display_name: "Requester",
        event_id: "$event",
        is_seen: false,
        reason: "Please let me in",
        timestamp: 1,
        user_id: "@requester:example.org",
      },
    ],
  };
}

function makePermissions(): Permissions {
  return {
    can_send_message: true,
    can_edit_name: true,
    can_edit_avatar: true,
    can_edit_topic: true,
    can_kick: true,
    can_ban: true,
    can_invite: true,
    can_change_roles: true,
    can_enable_e2ee: true,
    can_change_visibility: true,
    can_redact_others: true,
    can_edit_emoticons: true,
    can_edit_children: true,
    can_upgrade_room: true,
  };
}

function makeRoom(overrides: Partial<RoomSummary> = {}): RoomSummary {
  return {
    avatar_url: null,
    can_invite: true,
    client_id: "client-1",
    display_name: "Room name",
    highlight_count: 0,
    invite_sender_id: null,
    is_direct: false,
    is_encrypted: false,
    last_event_preview: null,
    last_event_timestamp: null,
    member_count: 2,
    membership: "Joined",
    permalink: null,
    push_rule: "Notify",
    room_id: "!room:example.org",
    room_type: RoomType.Default,
    room_version: "10",
    topic: null,
    unread_count: 0,
    upgrade: {
      predecessor_room_id: null,
      successor_reason: null,
      successor_room_id: null,
    },
    ...overrides,
  };
}
