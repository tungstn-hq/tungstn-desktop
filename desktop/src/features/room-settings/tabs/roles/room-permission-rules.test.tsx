// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RoomType,
  type AppEvent,
  type Permissions,
  type RoomModerationState,
  type RoomPowerLevelState,
} from "@/core/types";
import {
  fetchRoomPermissions,
  getCachedRoomPermissions,
  resetRoomPermissionsCache,
} from "@/features/permissions";
import { RoomPeopleProvider, useRoomPeople } from "../../context/room-people-context";
import { RoomPermissionRules } from "./room-permission-rules";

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
  getRoomModerationState: vi.fn(),
  getRoomPermissions: vi.fn(),
  getRoomPowerLevels: vi.fn(),
  getRoomPowerLevelTags: vi.fn(),
  setRoomEventPowerLevel: vi.fn(),
  updateRoomPowerLevelDefaults: vi.fn(),
}));

const spaceBridgeMocks = vi.hoisted(() => ({
  getSpaceMembers: vi.fn(),
  getSpaceModerationState: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
  getRoomMembers: (clientId: string, roomId: string) =>
    roomBridgeMocks.getRoomMembers(clientId, roomId),
  getRoomModerationState: (clientId: string, roomId: string) =>
    roomBridgeMocks.getRoomModerationState(clientId, roomId),
  getRoomPermissions: (clientId: string, roomId: string) =>
    roomBridgeMocks.getRoomPermissions(clientId, roomId),
  getRoomPowerLevels: (clientId: string, roomId: string) =>
    roomBridgeMocks.getRoomPowerLevels(clientId, roomId),
  getRoomPowerLevelTags: (clientId: string, roomId: string) =>
    roomBridgeMocks.getRoomPowerLevelTags(clientId, roomId),
  setRoomEventPowerLevel: (
    clientId: string,
    roomId: string,
    eventType: string,
    powerLevel?: number | null,
  ) => roomBridgeMocks.setRoomEventPowerLevel(clientId, roomId, eventType, powerLevel),
  updateRoomPowerLevelDefaults: (clientId: string, roomId: string, patch: unknown) =>
    roomBridgeMocks.updateRoomPowerLevelDefaults(clientId, roomId, patch),
}));

vi.mock("@/core/bridge/spaces", () => ({
  getSpaceMembers: (clientId: string, roomId: string) =>
    spaceBridgeMocks.getSpaceMembers(clientId, roomId),
  getSpaceModerationState: (clientId: string, roomId: string) =>
    spaceBridgeMocks.getSpaceModerationState(clientId, roomId),
}));

function RulesHarness() {
  const { levels } = useRoomPeople();
  return levels ? <RoomPermissionRules levels={levels} /> : null;
}

function makePowerLevels(overrides: Partial<RoomPowerLevelState> = {}): RoomPowerLevelState {
  return {
    defaults: {
      users_default: 0,
      events_default: 0,
      state_default: 50,
      invite: 0,
      kick: 50,
      ban: 50,
      redact: 50,
      notifications_room: 50,
    },
    events: [],
    users: [],
    creator_user_ids: [],
    current_user_id: "@admin:example.org",
    current_user_power_level: 100,
    current_user_is_creator: false,
    can_edit: true,
    ...overrides,
  };
}

function makeModerationState(): RoomModerationState {
  return {
    muted_users: [],
    banned_users: [],
    message_send_power_level: 0,
    current_user_power_level: 100,
    can_change_power_levels: true,
    can_ban_users: true,
  };
}

const cachedPermissions: Permissions = {
  can_send_message: true,
  can_edit_name: false,
  can_edit_avatar: false,
  can_edit_topic: false,
  can_kick: false,
  can_ban: false,
  can_invite: true,
  can_change_roles: true,
  can_enable_e2ee: false,
  can_change_visibility: false,
  can_redact_others: false,
  can_edit_emoticons: false,
  can_edit_children: false,
  can_upgrade_room: false,
  can_join_voice: false,
};

describe("RoomPermissionRules", () => {
  let container: HTMLDivElement;
  let root: Root;
  let reloadPermissionsMock: ReturnType<typeof vi.fn<() => Promise<void>>>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    reloadPermissionsMock = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    resetRoomPermissionsCache();

    roomBridgeMocks.getRoomMembers.mockReset().mockResolvedValue([]);
    roomBridgeMocks.getRoomModerationState.mockReset().mockResolvedValue(makeModerationState());
    roomBridgeMocks.getRoomPermissions.mockReset().mockResolvedValue(cachedPermissions);
    roomBridgeMocks.getRoomPowerLevels.mockReset().mockResolvedValue(makePowerLevels());
    roomBridgeMocks.getRoomPowerLevelTags.mockReset().mockResolvedValue({
      source: "None",
      tags: [],
      can_edit: true,
    });
    roomBridgeMocks.setRoomEventPowerLevel.mockReset().mockResolvedValue(undefined);
    roomBridgeMocks.updateRoomPowerLevelDefaults.mockReset().mockResolvedValue(undefined);
    spaceBridgeMocks.getSpaceMembers.mockReset().mockResolvedValue([]);
    spaceBridgeMocks.getSpaceModerationState.mockReset().mockResolvedValue(makeModerationState());
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    resetRoomPermissionsCache();
  });

  async function renderRules(props: {
    kind: "room" | "space";
    roomType?: RoomType;
    isDirect?: boolean;
  }) {
    await act(async () => {
      root.render(
        <RoomPeopleProvider
          clientId="client-1"
          roomId="!voice:example.org"
          name="Voice Lounge"
          kind={props.kind}
          roomType={props.roomType}
          isDirect={props.isDirect}
          onPermissionsChanged={reloadPermissionsMock}
        >
          <RulesHarness />
        </RoomPeopleProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector("ul")).not.toBeNull();
    });
  }

  function dialogButton(label: string): HTMLButtonElement {
    const dialog = document.querySelector("[role=dialog]");
    expect(dialog).not.toBeNull();
    const button = Array.from(dialog!.querySelectorAll<HTMLButtonElement>("button")).find(
      (entry) =>
        entry.getAttribute("aria-label") === label
        || entry.textContent?.trim() === label,
    );
    expect(button).toBeDefined();
    return button!;
  }

  it("shows state_default fallback and updates org.matrix.msc3401.call.member on VoipRoom", async () => {
    const levels = makePowerLevels();
    roomBridgeMocks.getRoomPowerLevels.mockImplementation(async () => structuredClone(levels));
    roomBridgeMocks.setRoomEventPowerLevel.mockImplementation(
      async (_clientId, _roomId, eventType, powerLevel) => {
        levels.events = [{ event_type: eventType, power_level: powerLevel }];
      },
    );
    await fetchRoomPermissions("client-1", "!voice:example.org");
    expect(getCachedRoomPermissions("client-1", "!voice:example.org")).toEqual({
      status: "ready",
      value: cachedPermissions,
    });

    await renderRules({ kind: "room", roomType: RoomType.VoipRoom, isDirect: false });

    const voiceRule = container.querySelector(
      "li:has(button[aria-label='Change permission. Who can join voice calls?'])",
    );
    expect(voiceRule).not.toBeNull();
    expect(voiceRule!.textContent).toContain("Who can join voice calls?");
    expect(voiceRule!.textContent).toContain("Moderators and above");

    await act(async () => {
      voiceRule!.querySelector("button")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {
      dialogButton("Members and above").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {
      dialogButton("Apply permission").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(roomBridgeMocks.setRoomEventPowerLevel).toHaveBeenCalledWith(
      "client-1",
      "!voice:example.org",
      "org.matrix.msc3401.call.member",
      0,
    );
    expect(reloadPermissionsMock).toHaveBeenCalledTimes(1);
    expect(getCachedRoomPermissions("client-1", "!voice:example.org")).toBeUndefined();
    expect(voiceRule!.textContent).toContain("Members and above");
  });

  it("displays Members and above when org.matrix.msc3401.call.member is set to 0", async () => {
    roomBridgeMocks.getRoomPowerLevels.mockResolvedValue(
      makePowerLevels({
        events: [{ event_type: "org.matrix.msc3401.call.member", power_level: 0 }],
      }),
    );

    await renderRules({ kind: "room", roomType: RoomType.VoipRoom, isDirect: false });

    const voiceRule = container.querySelector(
      "li:has(button[aria-label='Change permission. Who can join voice calls?'])",
    );
    expect(voiceRule).not.toBeNull();
    expect(voiceRule!.textContent).toContain("Members and above");
  });

  it("shows Who can join voice calls on 1:1 DMs", async () => {
    await renderRules({ kind: "room", roomType: RoomType.Default, isDirect: true });
    expect(container.textContent).toContain("Who can join voice calls?");
  });

  it("hides Who can join voice calls on regular group text rooms and Spaces", async () => {
    await renderRules({ kind: "room", roomType: RoomType.Default, isDirect: false });
    expect(container.textContent).not.toContain("Who can join voice calls?");

    await renderRules({ kind: "space", roomType: RoomType.Space, isDirect: false });
    expect(container.textContent).not.toContain("Who can join voice calls?");
  });
});
