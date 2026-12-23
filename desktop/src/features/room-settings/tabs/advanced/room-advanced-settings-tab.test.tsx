// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomType, type Permissions, type RoomSummary } from "@/core/types";
import { useNavigationRestoration, useNavigationStore } from "@/features/navigation";
import * as timeline from "@/features/timeline";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import type { RoomSettingsContext } from "../../context/room-settings-context";
import { RoomAdvancedSettingsTab } from "./room-advanced-settings-tab";

const roomBridgeMocks = vi.hoisted(() => ({
  upgradeRoom: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", async () => {
  const actual = await vi.importActual<typeof import("@/core/bridge/rooms")>(
    "@/core/bridge/rooms",
  );
  return {
    ...actual,
    upgradeRoom: (...args: unknown[]) => roomBridgeMocks.upgradeRoom(...args),
  };
});

describe("RoomAdvancedSettingsTab", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    roomBridgeMocks.upgradeRoom.mockReset();
    roomBridgeMocks.upgradeRoom.mockResolvedValue("!new:example.org");
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("shows room version and upgrade history", async () => {
    await renderAdvancedTab(
      makeContext({
        room: makeRoom({
          upgrade: {
            predecessor_room_id: "!old:example.org",
            successor_room_id: null,
            successor_reason: null,
          },
        }),
      }),
    );

    expect(container.textContent).toContain("Current: 10");
    expect(container.textContent).toContain("Homeserver default");
    expect(container.textContent).toContain("Replaces !old:example.org");
    expect(getButton("Open")?.disabled).toBe(true);
  });

  it("opens the exact predecessor at its saved position from upgrade history", async () => {
    const current = makeRoom({ upgrade: {
      predecessor_room_id: "!old:example.org", successor_room_id: null, successor_reason: null,
    } });
    const previous = makeRoom({ room_id: "!old:example.org", upgrade: {
      predecessor_room_id: null, successor_room_id: current.room_id, successor_reason: "Upgrade",
    } });
    const clientId = current.client_id;
    const close = vi.fn();
    const context = makeContext({ room: current, close });
    const readPosition = vi.spyOn(timeline, "readPosition").mockReturnValueOnce({
      version: 1, eventId: "$old-position", viewportOffset: 20, mode: "history", latestTimestamp: 1,
    });
    useClientStore.setState({ activeClientId: clientId });
    useRoomStore.setState({ rooms: [current, { ...previous, membership: "Left" }], activeRoomId: current.room_id, hasInitialized: true });
    useSpaceStore.setState({ spaces: [], hasInitialized: true, activeSpaceId: null, activeMetaSpace: null });
    useNavigationStore.setState({ clientId, pending: null, destination: { kind: "inbox" } });
    function Settings() {
      useNavigationRestoration();
      return <RoomAdvancedSettingsTab {...context} />;
    }
    try {
      await act(async () => root.render(<Settings />));
      expect(getButton("Open")?.disabled).toBe(true);
      await act(async () => useRoomStore.getState().upsertRoom(previous));
      const open = getButton("Open")!;
      expect(open.disabled).toBe(false);
      await act(async () => open.click());
      expect(close).toHaveBeenCalledOnce();
      expect(useRoomStore.getState().activeRoomId).toBe(previous.room_id);
      expect(timeline.getTimelineEventFocus(clientId, previous.room_id)).toMatchObject({
        eventId: "$old-position", viewportOffset: 20, restoreLatest: false,
      });
      await act(async () => useRoomStore.getState().setActiveRoom(previous.room_id));
      expect(useRoomStore.getState().activeRoomId).toBe(current.room_id);
    } finally {
      readPosition.mockRestore();
    }
  });

  it("upgrades to the recommended homeserver default", async () => {
    const reloadRoom = vi.fn().mockResolvedValue(undefined);
    const reloadSpaces = vi.fn().mockResolvedValue(undefined);

    await renderAdvancedTab(makeContext({ reloadRoom, reloadSpaces }));
    await act(async () => {
      getButton("Upgrade room")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.upgradeRoom).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "11",
      );
    });
    expect(reloadRoom).toHaveBeenCalled();
    expect(reloadSpaces).toHaveBeenCalled();
    expect(container.textContent).toContain("Replacement room created: !new:example.org");
  });

  it("disables upgrade when permission is missing", async () => {
    await renderAdvancedTab(
      makeContext({
        permissions: { ...makePermissions(), can_upgrade_room: false },
      }),
    );

    expect(container.textContent).toContain("You do not have permission");
    expect(getButton("Upgrade room")?.disabled).toBe(true);
  });

  async function renderAdvancedTab(context: RoomSettingsContext): Promise<void> {
    await act(async () => {
      root.render(createElement(RoomAdvancedSettingsTab, context));
    });
  }

  function getButton(label: string): HTMLButtonElement | null {
    return (
      Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim() === label,
      ) ?? null
    );
  }
});

function makeContext(
  overrides: Partial<RoomSettingsContext> = {},
): RoomSettingsContext {
  return {
    capabilities: {
      roomVersions: {
        default_version: "11",
        available: [
          { version: "10", stability: "Stable" },
          { version: "11", stability: "Stable" },
        ],
      },
    },
    close: () => undefined,
    bridgeState: null,
    bridgeStateError: null,
    isLoadingBridgeState: false,
    isLoadingKnockRequests: false,
    isLoadingPollHistoryState: false,
    knockRequests: null,
    knockRequestsError: null,
    openGlobalNotificationSettings: () => undefined,
    permissions: makePermissions(),
    pollHistoryState: null,
    pollHistoryStateError: null,
    preferences: {
      developerMode: false,
    },
    reloadBridgeState: async () => undefined,
    reloadKnockRequests: async () => undefined,
    reloadPermissions: async () => undefined,
    reloadPollHistoryState: async () => undefined,
    reloadRoom: async () => undefined,
    reloadSpaces: async () => undefined,
    room: makeRoom(),
    ...overrides,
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
    client_id: "client-1",
    room_id: "!room:example.org",
    display_name: "Room name",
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
    is_encrypted: false,
    is_direct: false,
    invite_sender_id: null,
    can_invite: true,
    unread_count: 0,
    highlight_count: 0,
    last_event_timestamp: null,
    last_event_preview: null,
    push_rule: "Notify",
    member_count: 2,
    ...overrides,
  };
}
