// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AppEvent,
  type RoomModerationState,
  type RoomPowerLevelState,
} from "@/core/types";
import { RoomPeopleProvider } from "../../context/room-people-context";
import { MembersSettings } from "../../components/room-settings/room-members-settings";
import { RoomRolesSettingsTab } from "./room-roles-settings-tab";

const subscribers = vi.hoisted(() => new Set<(event: AppEvent) => void>());
vi.mock("@/core/bridge/events", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/core/bridge/events")>(),
  onCoreEvent: (listener: (event: AppEvent) => void) => {
    subscribers.add(listener);
    return () => subscribers.delete(listener);
  },
}));

const roomBridgeMocks = vi.hoisted(() => ({
  getRoomMembers: vi.fn(),
  setMemberRole: vi.fn(),
  getRoomModerationState: vi.fn(),
  getRoomPowerLevels: vi.fn(),
  getRoomPowerLevelTags: vi.fn(),
  setRoomPowerLevelTags: vi.fn(),
  uploadPowerLevelTagIcon: vi.fn(),
  uploadPowerLevelTagIconFile: vi.fn(),
  setRoomEventPowerLevel: vi.fn(),
  setRoomUserPowerLevel: vi.fn(),
  updateRoomPowerLevelDefaults: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
  getRoomMembers: (clientId: string, roomId: string) => roomBridgeMocks.getRoomMembers(clientId, roomId),
  setMemberRole: (...args: unknown[]) => roomBridgeMocks.setMemberRole(...args),
  getRoomModerationState: (clientId: string, roomId: string) =>
    roomBridgeMocks.getRoomModerationState(clientId, roomId),
  getRoomPowerLevels: (clientId: string, roomId: string) =>
    roomBridgeMocks.getRoomPowerLevels(clientId, roomId),
  getRoomPowerLevelTags: (clientId: string, roomId: string) =>
    roomBridgeMocks.getRoomPowerLevelTags(clientId, roomId),
  setRoomPowerLevelTags: (clientId: string, roomId: string, tags: unknown) =>
    roomBridgeMocks.setRoomPowerLevelTags(clientId, roomId, tags),
  uploadPowerLevelTagIcon: (clientId: string, roomId: string, bytes: number[], mimeType: string) =>
    roomBridgeMocks.uploadPowerLevelTagIcon(clientId, roomId, bytes, mimeType),
  uploadPowerLevelTagIconFile: (clientId: string, roomId: string, file: File) =>
    roomBridgeMocks.uploadPowerLevelTagIconFile(clientId, roomId, file),
  setRoomEventPowerLevel: (
    clientId: string,
    roomId: string,
    eventType: string,
    powerLevel?: number | null,
  ) => roomBridgeMocks.setRoomEventPowerLevel(clientId, roomId, eventType, powerLevel),
  setRoomUserPowerLevel: (
    clientId: string,
    roomId: string,
    userId: string,
    powerLevel?: number | null,
  ) => roomBridgeMocks.setRoomUserPowerLevel(clientId, roomId, userId, powerLevel),
  updateRoomPowerLevelDefaults: (clientId: string, roomId: string, patch: unknown) =>
    roomBridgeMocks.updateRoomPowerLevelDefaults(clientId, roomId, patch),
}));

describe("RoomRolesSettingsTab", () => {
  let container: HTMLDivElement;
  let root: Root;
  let reloadPermissionsMock: ReturnType<typeof vi.fn<() => Promise<void>>>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    reloadPermissionsMock = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);

    roomBridgeMocks.getRoomMembers.mockReset();
    roomBridgeMocks.setMemberRole.mockReset().mockResolvedValue(undefined);
    roomBridgeMocks.getRoomMembers.mockResolvedValue([
      { user_id: "@blair:example.org", display_name: "Blair", role: "Member", power_level: 0, is_creator: false },
      { user_id: "@admin:example.org", display_name: "Alex", role: "Administrator", power_level: 100, is_creator: false },
    ]);
    roomBridgeMocks.getRoomModerationState.mockReset();
    roomBridgeMocks.getRoomPowerLevels.mockReset();
    roomBridgeMocks.getRoomPowerLevelTags.mockReset();
    roomBridgeMocks.setRoomPowerLevelTags.mockReset();
    roomBridgeMocks.uploadPowerLevelTagIcon.mockReset();
    roomBridgeMocks.setRoomEventPowerLevel.mockReset();
    roomBridgeMocks.setRoomUserPowerLevel.mockReset();
    roomBridgeMocks.updateRoomPowerLevelDefaults.mockReset();
    roomBridgeMocks.getRoomModerationState.mockResolvedValue(makeModerationState());
    roomBridgeMocks.getRoomPowerLevels.mockResolvedValue(makePowerLevels());
    roomBridgeMocks.getRoomPowerLevelTags.mockResolvedValue({
      source: "None",
      tags: [],
      can_edit: true,
    });
    roomBridgeMocks.setRoomPowerLevelTags.mockResolvedValue(undefined);
    roomBridgeMocks.uploadPowerLevelTagIcon.mockResolvedValue("mxc://example.org/uploaded");
    roomBridgeMocks.setRoomEventPowerLevel.mockResolvedValue(undefined);
    roomBridgeMocks.setRoomUserPowerLevel.mockResolvedValue(undefined);
    roomBridgeMocks.updateRoomPowerLevelDefaults.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("saves changed default power levels through the room bridge", async () => {
    await renderRolesTab();

    await openAdvanced();
    const inviteInput = await waitForInput("Invite");
    await act(async () => {
      setInputValue(inviteInput, "25");
    });
    const advanced = getButton("Advanced permissions")!;
    await click(advanced);
    expect(advanced.getAttribute("aria-expanded")).toBe("false");
    expect(getInputByLabel("Invite")).toBeNull();
    await openAdvanced();
    expect((await waitForInput("Invite")).value).toBe("25");

    await act(async () => {
      getButton("Save")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.updateRoomPowerLevelDefaults).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        {
          ban: null,
          events_default: null,
          invite: 25,
          kick: null,
          notifications_room: null,
          redact: null,
          state_default: null,
          users_default: null,
        },
      );
    });
    expect(reloadPermissionsMock).toHaveBeenCalled();
  });

  it("adds an event-specific power level", async () => {
    await renderRolesTab();

    await openAdvanced();
    const eventTypeInput = await waitForPlaceholder("m.room.message");
    const eventPowerInput = getInputByLabel("Power level");
    const addEventPowerTrigger = container.querySelector<HTMLButtonElement>(
      'button[role="combobox"][aria-label="Power level"]',
    );
    expect(addEventPowerTrigger).not.toBeNull();
    await act(async () => {
      setInputValue(eventTypeInput, "m.room.topic");
      setInputValue(eventPowerInput, "50");
    });

    await act(async () => {
      getButton("Add")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.setRoomEventPowerLevel).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "m.room.topic",
        50,
      );
    });
  });

  it("applies one scoped permission only after review and refreshes the audience", async () => {
    const levels = makePowerLevels();
    roomBridgeMocks.getRoomPowerLevels.mockImplementation(async () => structuredClone(levels));
    roomBridgeMocks.updateRoomPowerLevelDefaults.mockImplementation(async (_client, _id, patch) => {
      levels.defaults.invite = patch.invite;
    });
    await renderRolesTab();
    const rule = container.querySelector("li:has(button[aria-label='Change permission. Who can invite people?'])")!;
    const edit = rule.querySelector("button")!;
    expect(rule.textContent).toContain("Members and above");
    await click(edit);
    await click(dialogButton("Moderators and above"));
    await click(dialogButton("Cancel"));
    expect(roomBridgeMocks.updateRoomPowerLevelDefaults).not.toHaveBeenCalled();
    await click(edit);
    await click(dialogButton("Moderators and above"));
    await click(dialogButton("Apply permission"));
    expect(roomBridgeMocks.updateRoomPowerLevelDefaults).toHaveBeenCalledTimes(1);
    expect(roomBridgeMocks.updateRoomPowerLevelDefaults.mock.calls[0]?.slice(0, 2)).toEqual(["client-1", "!room:example.org"]);
    expect(rule.textContent).toContain("Moderators and above");
    expect(roomBridgeMocks.setMemberRole).not.toHaveBeenCalled();
  });

  it("filters members by ID, keeps failed edits open, and refreshes one person after retry", async () => {
    roomBridgeMocks.setRoomUserPowerLevel
      .mockRejectedValueOnce(new Error("Server refused the change"))
      .mockImplementation(async () => {
        roomBridgeMocks.getRoomMembers.mockResolvedValue([
          { user_id: "@blair:example.org", display_name: "Blair", role: "Moderator", power_level: 50, is_creator: false },
        ]);
      });
    await renderRolesTab();
    await act(async () => setInputValue(container.querySelector("input[type=search]")!, "@BLAIR"));
    expect(container.querySelector("ul")!.textContent).not.toContain("Alex");
    const trigger = container.querySelector<HTMLButtonElement>("[aria-label='Change role for Blair']")!;
    await click(trigger);
    await click(dialogButton("Moderator"));
    await click(dialogButton("Cancel"));
    expect(roomBridgeMocks.setRoomUserPowerLevel).not.toHaveBeenCalled();
    await click(trigger);
    await click(dialogButton("Moderator"));
    await click(dialogButton("Apply role"));
    expect(document.querySelector("[role=dialog]")?.textContent).toContain("Server refused the change");
    await click(dialogButton("Apply role"));
    expect(roomBridgeMocks.setRoomUserPowerLevel).toHaveBeenLastCalledWith("client-1", "!room:example.org", "@blair:example.org", 50);
    expect(roomBridgeMocks.setMemberRole).not.toHaveBeenCalled();
    expect(container.querySelector("ul")!.textContent).toContain("Moderator");
  });

  it("explains personal access with a custom threshold and presents read-only roles", async () => {
    const levels = makePowerLevels({ can_edit: false, current_user_power_level: 50 });
    levels.defaults.invite = 75;
    roomBridgeMocks.getRoomPowerLevels.mockResolvedValue(levels);
    await renderRolesTab();
    const rules = Array.from(container.querySelectorAll("li")).find((row) => row.textContent?.includes("Who can invite people?"));
    expect(rules?.textContent).toContain("People with level 75 or higher");
    expect(rules?.textContent).toContain("Your role does not have this permission");
    expect(rules?.querySelector("button")).toBeNull();
    expect(container.textContent).toContain("You can view these permissions");
    expect(container.querySelector("[aria-label='Change role for Blair']")).toBeNull();
    await openAdvanced();
    expect(getInputByLabel("Invite").disabled).toBe(true);
  });

  it("keeps a confirmed write separate from a failed refresh and retries only the read", async () => {
    const levels = makePowerLevels();
    roomBridgeMocks.getRoomPowerLevels.mockImplementation(async () => structuredClone(levels));
    roomBridgeMocks.updateRoomPowerLevelDefaults.mockImplementation(async () => { levels.defaults.invite = 50; });
    reloadPermissionsMock.mockRejectedValueOnce(new Error("Refresh unavailable"));
    await renderRolesTab();
    await click(container.querySelector("[aria-label='Change permission. Who can invite people?']")!);
    await click(dialogButton("Moderators and above"));
    await click(dialogButton("Apply permission"));
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(container.textContent).toContain("Refresh unavailable");
    await click(getButton("Retry")!);
    expect(reloadPermissionsMock).toHaveBeenCalledTimes(2);
    expect(roomBridgeMocks.updateRoomPowerLevelDefaults).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain("Refresh unavailable");
  });

  it("ignores another room's update and an older response after a demotion", async () => {
    let finishOld!: (value: RoomPowerLevelState) => void;
    roomBridgeMocks.getRoomPowerLevels.mockResolvedValueOnce(makePowerLevels())
      .mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }))
      .mockResolvedValueOnce(makePowerLevels({ can_edit: false, current_user_power_level: 0 }));
    await renderRolesTab();
    const roomUpdated = (roomId: string) => subscribers.forEach((listener) => listener({
      domain: "RoomUpdated", payload: { client_id: "client-1", room_id: roomId },
    }));
    await act(async () => roomUpdated("!other:example.org"));
    expect(roomBridgeMocks.getRoomPowerLevels).toHaveBeenCalledTimes(1);
    await act(async () => roomUpdated("!room:example.org"));
    await act(async () => roomUpdated("!room:example.org"));
    await act(async () => finishOld(makePowerLevels()));
    expect(container.querySelector("[aria-label='Change role for Blair']")).toBeNull();
    expect(container.querySelector("[aria-label='Change permission. Who can invite people?']")).toBeNull();
    expect(container.textContent).toContain("You can view these permissions");
  });

  async function click(element: HTMLElement) {
    expect(element).toBeTruthy();
    await act(async () => element.click());
  }

  function dialogButton(label: string): HTMLButtonElement {
    const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>("[role=dialog] button"));
    return buttons.find((button) => (button.getAttribute("aria-label") || button.textContent)?.trim() === label)!;
  }

  async function openAdvanced() {
    const trigger = getButton("Advanced permissions")!;
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    await click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
  }

  async function renderRolesTab(): Promise<void> {
    await act(async () => {
      root.render(
        <RoomPeopleProvider clientId="client-1" roomId="!room:example.org" kind="room"
          name="Workshop" onPermissionsChanged={reloadPermissionsMock}>
          <MembersSettings canInvite={false} />
          <RoomRolesSettingsTab />
        </RoomPeopleProvider>,
      );
    });
  }

  async function waitForInput(label: string): Promise<HTMLInputElement> {
    await vi.waitFor(() => {
      expect(getInputByLabel(label)).not.toBeNull();
    });

    return getInputByLabel(label);
  }

  async function waitForPlaceholder(placeholder: string): Promise<HTMLInputElement> {
    await vi.waitFor(() => {
      expect(container.querySelector<HTMLInputElement>(`input[placeholder='${placeholder}']`)).not.toBeNull();
    });

    return container.querySelector<HTMLInputElement>(`input[placeholder='${placeholder}']`)!;
  }

  function getInputByLabel(label: string): HTMLInputElement {
    return container.querySelector<HTMLInputElement>(`input[aria-label='${label}']`)!;
  }

  function getButton(label: string): HTMLButtonElement | null {
    return (
      Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim() === label,
      ) ?? null
    );
  }


});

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

function makePowerLevels(
  overrides: Partial<RoomPowerLevelState> = {},
): RoomPowerLevelState {
  return {
    can_edit: true,
    creator_user_ids: [],
    current_user_id: "@admin:example.org",
    current_user_is_creator: false,
    current_user_power_level: 100,
    defaults: {
      ban: 50,
      events_default: 0,
      invite: 0,
      kick: 50,
      notifications_room: 50,
      redact: 50,
      state_default: 50,
      users_default: 0,
    },
    events: [
      {
        event_type: "m.room.name",
        power_level: 50,
      },
    ],
    users: [
      {
        avatar_url: null,
        can_edit: true,
        display_name: "Admin",
        power_level: 100,
        user_id: "@admin:example.org",
      },
    ],
    ...overrides,
  };
}

function makeModerationState(
  overrides: Partial<RoomModerationState> = {},
): RoomModerationState {
  return {
    banned_users: [],
    can_ban_users: true,
    can_change_power_levels: true,
    current_user_power_level: 100,
    message_send_power_level: 0,
    muted_users: [],
    ...overrides,
  };
}
