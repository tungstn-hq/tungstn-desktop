// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomType, type RoomAccessSettingsState, type RoomSummary } from "@/core/types";
import type { RoomSettingsContext } from "../../context/room-settings-context";
import { defaultRoomAccessPermissions } from "../../model/room-access-settings";
import { RoomAccessSettingsTab } from "./room-access-settings-tab";

const roomBridgeMocks = vi.hoisted(() => ({
  addRoomLocalAlias: vi.fn(),
  getRoomAccessSettings: vi.fn(),
  removeRoomLocalAlias: vi.fn(),
  setRoomCanonicalAlias: vi.fn(),
  setRoomDirectoryVisibility: vi.fn(),
  setRoomGuestAccess: vi.fn(),
  setRoomHistoryVisibility: vi.fn(),
  setRoomJoinRule: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
  addRoomLocalAlias: (clientId: string, roomId: string, alias: string) =>
    roomBridgeMocks.addRoomLocalAlias(clientId, roomId, alias),
  getRoomAccessSettings: (clientId: string, roomId: string) =>
    roomBridgeMocks.getRoomAccessSettings(clientId, roomId),
  removeRoomLocalAlias: (clientId: string, roomId: string, alias: string) =>
    roomBridgeMocks.removeRoomLocalAlias(clientId, roomId, alias),
  setRoomCanonicalAlias: (clientId: string, roomId: string, canonicalAlias?: string | null) =>
    roomBridgeMocks.setRoomCanonicalAlias(clientId, roomId, canonicalAlias),
  setRoomDirectoryVisibility: (clientId: string, roomId: string, visibility: string) =>
    roomBridgeMocks.setRoomDirectoryVisibility(clientId, roomId, visibility),
  setRoomGuestAccess: (clientId: string, roomId: string, guestAccess: string) =>
    roomBridgeMocks.setRoomGuestAccess(clientId, roomId, guestAccess),
  setRoomHistoryVisibility: (clientId: string, roomId: string, historyVisibility: string) =>
    roomBridgeMocks.setRoomHistoryVisibility(clientId, roomId, historyVisibility),
  setRoomJoinRule: (clientId: string, roomId: string, joinRule: string) =>
    roomBridgeMocks.setRoomJoinRule(clientId, roomId, joinRule),
}));

describe("RoomAccessSettingsTab", () => {
  let container: HTMLDivElement;
  let root: Root;
  let reloadRoom: () => Promise<void>;
  let reloadRoomMock: ReturnType<typeof vi.fn<() => Promise<void>>>;
  let reloadSpaces: () => Promise<void>;
  let reloadSpacesMock: ReturnType<typeof vi.fn<() => Promise<void>>>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    reloadRoomMock = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    reloadSpacesMock = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    reloadRoom = async () => {
      await reloadRoomMock();
    };
    reloadSpaces = async () => {
      await reloadSpacesMock();
    };

    roomBridgeMocks.addRoomLocalAlias.mockReset();
    roomBridgeMocks.getRoomAccessSettings.mockReset();
    roomBridgeMocks.removeRoomLocalAlias.mockReset();
    roomBridgeMocks.setRoomCanonicalAlias.mockReset();
    roomBridgeMocks.setRoomDirectoryVisibility.mockReset();
    roomBridgeMocks.setRoomGuestAccess.mockReset();
    roomBridgeMocks.setRoomHistoryVisibility.mockReset();
    roomBridgeMocks.setRoomJoinRule.mockReset();
    roomBridgeMocks.addRoomLocalAlias.mockResolvedValue(undefined);
    roomBridgeMocks.getRoomAccessSettings.mockResolvedValue(makeAccessSettings());
    roomBridgeMocks.removeRoomLocalAlias.mockResolvedValue(undefined);
    roomBridgeMocks.setRoomCanonicalAlias.mockResolvedValue(undefined);
    roomBridgeMocks.setRoomDirectoryVisibility.mockResolvedValue(undefined);
    roomBridgeMocks.setRoomGuestAccess.mockResolvedValue(undefined);
    roomBridgeMocks.setRoomHistoryVisibility.mockResolvedValue(undefined);
    roomBridgeMocks.setRoomJoinRule.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("saves a canonical alias through the room bridge", async () => {
    await renderAccessTab();

    const trigger = await waitForCanonicalSelectTrigger();
    await selectOption(trigger, "Custom address…");
    const input = getInputByLabelText("Custom canonical alias");
    expect(input).not.toBeNull();
    await act(async () => {
      setInputValue(input!, "#room:example.org");
    });

    await act(async () => {
      getEnabledButton("Save")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.setRoomCanonicalAlias).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "#room:example.org",
      );
    });
    expect(roomBridgeMocks.setRoomJoinRule).not.toHaveBeenCalled();
    expect(reloadRoomMock).toHaveBeenCalled();
    expect(reloadSpacesMock).toHaveBeenCalled();
  });

  it("keeps unsupported join rules read-only", async () => {
    roomBridgeMocks.getRoomAccessSettings.mockResolvedValue(
      makeAccessSettings({ join_rule: "Restricted", join_rule_raw: "restricted" }),
    );

    await renderAccessTab();

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Restricted");
    });

    const joinRuleTrigger = container.querySelector<HTMLElement>("[role='combobox']");
    const isDisabled =
      joinRuleTrigger?.hasAttribute("disabled") ||
      joinRuleTrigger?.getAttribute("data-disabled") !== null;

    expect(isDisabled).toBe(true);
  });

  it("renders join rule, history visibility, guest access, and directory visibility without boxed field rows", async () => {
    await renderAccessTab();

    await vi.waitFor(() => {
      const labels = Array.from(
        container.querySelectorAll<HTMLElement>("[data-settings-control-row] label"),
      ).map((label) => label.textContent?.trim());
      expect(labels).toContain("Join rule");
      expect(labels).toContain("History visibility");
    });

    const controlRows = Array.from(
      container.querySelectorAll<HTMLElement>("[data-settings-control-row]"),
    ).filter((row) => {
      const labelText = row.querySelector("label")?.textContent?.trim();
      return labelText === "Join rule" || labelText === "History visibility";
    });
    expect(controlRows).toHaveLength(2);

    for (const row of controlRows) {
      const label = row.querySelector<HTMLLabelElement>("label");
      const htmlFor = label?.getAttribute("for");
      expect(htmlFor).toBeTruthy();
      const trigger = row.querySelector<HTMLButtonElement>(`#${CSS.escape(htmlFor!)}[role="combobox"]`);
      expect(trigger).not.toBeNull();
      expect(trigger?.classList.contains("w-full")).toBe(true);
      expect(trigger?.classList.contains("min-w-0")).toBe(true);
      expect(trigger?.getAttribute("aria-describedby")).toBe(`${htmlFor}-description`);
      expect(row.querySelector(`#${CSS.escape(`${htmlFor}-description`)}`)?.textContent).toContain(
        "Current protocol value:",
      );
    }

    const switches = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="switch"]'));
    expect(switches).toHaveLength(2);
    for (const [switchEl, expectedLabel] of [
      [switches[0]!, "Allow guest access"],
      [switches[1]!, "List in room directory"],
    ] as const) {
      const label = container.querySelector<HTMLLabelElement>(`label[for="${CSS.escape(switchEl.id)}"]`);
      expect(label?.textContent?.trim()).toBe(expectedLabel);
      const describedBy = switchEl.getAttribute("aria-describedby");
      expect(describedBy).toBeTruthy();
      expect(container.querySelector(`#${CSS.escape(describedBy!)}`)?.textContent).toContain(
        "Current protocol value:",
      );
    }

    const accessControlsContainer = controlRows[0]!.parentElement;
    expect(accessControlsContainer?.querySelector(".bg-background\\/40")).toBeNull();

    await act(async () => {
      switches[0]!.click();
      switches[1]!.click();
    });

    await act(async () => {
      getEnabledButton("Save")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.setRoomGuestAccess).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "CanJoin",
      );
      expect(roomBridgeMocks.setRoomDirectoryVisibility).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "Public",
      );
    });
  });

  async function renderAccessTab(): Promise<void> {
    await act(async () => {
      root.render(createElement(RoomAccessSettingsTab, makeContext()));
    });
  }

  async function waitForCanonicalSelectTrigger(): Promise<HTMLButtonElement> {
    await vi.waitFor(() => {
      expect(getSelectTriggerByLabel("Canonical alias")).not.toBeNull();
    });

    return getSelectTriggerByLabel("Canonical alias")!;
  }

  function getSelectTriggerByLabel(labelText: string): HTMLButtonElement | null {
    const label = Array.from(container.querySelectorAll<HTMLLabelElement>("label")).find(
      (item) => item.textContent?.trim() === labelText,
    );
    if (!label?.htmlFor) return null;
    return container.querySelector<HTMLButtonElement>(`#${CSS.escape(label.htmlFor)}`);
  }

  function getInputByLabelText(labelText: string): HTMLInputElement | null {
    const label = Array.from(container.querySelectorAll<HTMLLabelElement>("label")).find(
      (item) => item.textContent?.trim() === labelText,
    );
    if (!label?.htmlFor) return null;
    return container.querySelector<HTMLInputElement>(`#${CSS.escape(label.htmlFor)}`);
  }

  async function selectOption(trigger: HTMLButtonElement, label: string): Promise<void> {
    await act(async () => {
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (item) => item.textContent?.trim() === label,
    );
    expect(option).toBeDefined();
    await act(async () => {
      option?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });
  }

  function getEnabledButton(label: string): HTMLButtonElement | null {
    return (
      Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim() === label && !button.disabled,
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
      openGlobalNotificationSettings: vi.fn(),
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
      reloadRoom,
      reloadSpaces,
      room: makeRoom(),
    };
  }
});

function makeAccessSettings(
  overrides: Partial<RoomAccessSettingsState> = {},
): RoomAccessSettingsState {
  return {
    permissions: {
      ...defaultRoomAccessPermissions,
      can_change_visibility: true,
    },
    join_rule: "Invite",
    join_rule_raw: "invite",
    guest_access: "Forbidden",
    guest_access_raw: "forbidden",
    history_visibility: "Shared",
    history_visibility_raw: "shared",
    canonical_alias: null,
    alt_aliases: [],
    permalink: null,
    directory_visibility: "Private",
    directory_visibility_raw: "private",
    directory_visibility_supported: true,
    can_change_directory_visibility: true,
    is_encrypted: false,
    ...overrides,
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(
    new InputEvent("input", {
      bubbles: true,
      data: value,
      inputType: "insertText",
    }),
  );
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
