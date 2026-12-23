// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RoomType,
  type RoomNotificationSettingsState,
  type RoomSummary,
} from "@/core/types";
import type { RoomSettingsContext } from "../../context/room-settings-context";
import { RoomNotificationsSettingsTab } from "./room-notifications-settings-tab";

const roomBridgeMocks = vi.hoisted(() => ({
  getRoomNotificationSettings: vi.fn(),
  setRoomNotificationSetting: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
  getRoomNotificationSettings: (clientId: string, roomId: string) =>
    roomBridgeMocks.getRoomNotificationSettings(clientId, roomId),
  setRoomNotificationSetting: (clientId: string, roomId: string, mode: string) =>
    roomBridgeMocks.setRoomNotificationSetting(clientId, roomId, mode),
}));

describe("RoomNotificationsSettingsTab", () => {
  let container: HTMLDivElement;
  let root: Root;
  let openGlobalNotificationSettingsMock: ReturnType<typeof vi.fn<() => void>>;
  let reloadRoomMock: ReturnType<typeof vi.fn<() => Promise<void>>>;
  let reloadSpacesMock: ReturnType<typeof vi.fn<() => Promise<void>>>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    openGlobalNotificationSettingsMock = vi.fn<() => void>();
    reloadRoomMock = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    reloadSpacesMock = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);

    roomBridgeMocks.getRoomNotificationSettings.mockReset();
    roomBridgeMocks.setRoomNotificationSetting.mockReset();
    roomBridgeMocks.getRoomNotificationSettings.mockResolvedValue(makeSettings());
    roomBridgeMocks.setRoomNotificationSetting.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("saves the selected notification setting through the room bridge", async () => {
    await renderNotificationsTab();

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Notification mode");
    });

    await act(async () => {
      getButton("Mute")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.setRoomNotificationSetting).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "DontNotify",
      );
    });
    expect(reloadRoomMock).toHaveBeenCalled();
    expect(reloadSpacesMock).toHaveBeenCalled();
  });

  it("opens global notification settings from the room tab", async () => {
    await renderNotificationsTab();

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Global settings");
    });

    await act(async () => {
      getButton("Global settings")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(openGlobalNotificationSettingsMock).toHaveBeenCalledOnce();
  });

  it("keeps the saved choice during a pending or failed write and lets the user retry", async () => {
    let failWrite!: (reason: Error) => void;
    roomBridgeMocks.setRoomNotificationSetting.mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => { failWrite = reject; }),
    );
    await renderNotificationsTab();
    const choices = Array.from(container.querySelectorAll<HTMLButtonElement>("button[aria-pressed]"));
    const mute = getButton("Mute")!;
    const saved = getButton("Default")!;

    await act(async () => mute.click());
    expect(choices.every((button) => button.disabled)).toBe(true);
    expect(saved.getAttribute("aria-pressed")).toBe("true");
    await act(async () => getButton("All messages")!.click());
    expect(roomBridgeMocks.setRoomNotificationSetting).toHaveBeenCalledTimes(1);

    await act(async () => failWrite(new Error("Could not save this room rule")));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Could not save this room rule");
    expect(choices.every((button) => !button.disabled)).toBe(true);
    expect(saved.getAttribute("aria-pressed")).toBe("true");
    expect(reloadRoomMock).not.toHaveBeenCalled();

    roomBridgeMocks.getRoomNotificationSettings.mockResolvedValue(makeSettings({
      mode: "DontNotify", effective_push_rule: "DontNotify",
    }));
    await act(async () => mute.click());
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(mute.getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toContain("Effective rule: Muted");
  });

  it("keeps one decorative check on the saved choice and restores its effective rule", async () => {
    let saved = makeSettings();
    roomBridgeMocks.getRoomNotificationSettings.mockImplementation(async () => saved);
    roomBridgeMocks.setRoomNotificationSetting.mockImplementation(async (_client, _room, mode: RoomNotificationSettingsState["mode"]) => {
      saved = makeSettings({ mode, effective_push_rule: mode === "Default" ? "Notify" : mode });
    });
    await renderNotificationsTab();
    for (const [label, rule] of [["All messages", "All messages"], ["Mentions and keywords", "Mentions and keywords"], ["Mute", "Muted"], ["Default", "All messages"]]) {
      const choices = Array.from(container.querySelectorAll<HTMLButtonElement>("button[aria-pressed]"));
      expect(choices).toHaveLength(4);
      const choice = choices.find(button => button.textContent?.startsWith(label!))!;
      await act(async () => choice.click());
      expect(choices.filter(button => button.getAttribute("aria-pressed") === "true")).toEqual([choice]);
      expect(choices.filter(button => button.querySelector('[aria-hidden="true"] .lucide-check'))).toEqual([choice]);
      expect(container.textContent).toContain(`Effective rule: ${rule}`);
    }
    await act(async () => getButton("Mute")!.click());
    await act(async () => root.render(null));
    await renderNotificationsTab();
    expect(getButton("Mute")?.getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toContain("Effective rule: Muted");
  });

  async function renderNotificationsTab(): Promise<void> {
    await act(async () => {
      root.render(createElement(RoomNotificationsSettingsTab, makeContext()));
    });
  }

  function getButton(label: string): HTMLButtonElement | null {
    return (
      Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.includes(label),
      ) ?? null
    );
  }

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
      knockRequests: null,
      knockRequestsError: null,
      openGlobalNotificationSettings: openGlobalNotificationSettingsMock,
      permissions: null,
      pollHistoryState: null,
      pollHistoryStateError: null,
      preferences: {
        developerMode: false,
      },
      reloadBridgeState: async () => undefined,
      reloadKnockRequests: async () => undefined,
      reloadPermissions: async () => undefined,
      reloadPollHistoryState: async () => undefined,
      reloadRoom: async () => {
        await reloadRoomMock();
      },
      reloadSpaces: async () => {
        await reloadSpacesMock();
      },
      room: makeRoom(),
    };
  }
});

function makeSettings(
  overrides: Partial<RoomNotificationSettingsState> = {},
): RoomNotificationSettingsState {
  return {
    client_id: "client-1",
    custom_sound_supported: false,
    default_push_rule: "Notify",
    effective_push_rule: "Notify",
    highlight_count: 1,
    is_direct: false,
    is_encrypted: true,
    mode: "Default",
    notification_count: 2,
    room_id: "!room:example.org",
    unread_count: 3,
    ...overrides,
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
