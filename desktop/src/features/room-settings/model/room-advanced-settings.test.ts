import { describe, expect, it } from "vitest";
import { RoomType, type Permissions, type RoomSummary } from "@/core/types";
import type { RoomSettingsContext } from "../context/room-settings-context";
import {
  canUpgradeRoom,
  hasRoomUpgradeRelation,
  isRoomAdvancedSettingsVisible,
  isRoomBridgeSettingsVisible,
  isRoomPollHistorySettingsVisible,
  recommendedRoomUpgradeVersion,
  roomUpgradeDisabledReason,
} from "./room-advanced-settings";

describe("room advanced settings model", () => {
  it("recommends the homeserver default when it differs from the room version", () => {
    const context = makeContext();

    expect(recommendedRoomUpgradeVersion(context)).toBe("11");
    expect(canUpgradeRoom(context)).toBe(true);
    expect(roomUpgradeDisabledReason(context)).toBeNull();
    expect(isRoomAdvancedSettingsVisible(context)).toBe(true);
  });

  it("hides advanced settings when no upgrade or history is relevant", () => {
    const context = makeContext({
      capabilities: {
        roomVersions: {
          default_version: "10",
          available: [{ version: "10", stability: "Stable" }],
        },
      },
      permissions: { ...makePermissions(), can_upgrade_room: false },
    });

    expect(recommendedRoomUpgradeVersion(context)).toBeNull();
    expect(isRoomAdvancedSettingsVisible(context)).toBe(false);
  });

  it("keeps advanced settings visible for room upgrade history", () => {
    const context = makeContext({
      room: makeRoom({
        upgrade: {
          predecessor_room_id: "!old:example.org",
          successor_room_id: null,
          successor_reason: null,
        },
      }),
      permissions: { ...makePermissions(), can_upgrade_room: false },
    });

    expect(hasRoomUpgradeRelation(context)).toBe(true);
    expect(isRoomAdvancedSettingsVisible(context)).toBe(true);
  });

  it("reports why upgrades are disabled", () => {
    expect(
      roomUpgradeDisabledReason(makeContext({ permissions: null })),
    ).toBe("permissions-loading");
    expect(
      roomUpgradeDisabledReason(makeContext({ capabilities: { roomVersions: null } })),
    ).toBe("capability-loading");
    expect(
      roomUpgradeDisabledReason(
        makeContext({ permissions: { ...makePermissions(), can_upgrade_room: false } }),
      ),
    ).toBe("permission-denied");
    expect(
      roomUpgradeDisabledReason(
        makeContext({
          room: makeRoom({
            upgrade: {
              predecessor_room_id: null,
              successor_room_id: "!new:example.org",
              successor_reason: null,
            },
          }),
        }),
      ),
    ).toBe("already-replaced");
  });

  it("shows bridge settings when bridge state events exist", () => {
    expect(isRoomBridgeSettingsVisible(makeContext())).toBe(false);
    expect(
      isRoomBridgeSettingsVisible(
        makeContext({
          bridgeState: {
            events: [
              {
                bridgebot: "@bridge:example.org",
                channel: { id: "general", display_name: "General", avatar_url: null, external_url: null },
                creator: null,
                event_type: "m.bridge",
                network: null,
                protocol: { id: "discord", display_name: "Discord", avatar_url: null, external_url: null },
                sender: "@bridge:example.org",
                state_key: "@bridge:example.org",
              },
            ],
          },
        }),
      ),
    ).toBe(true);
  });

  it("shows poll history only when the backend reports support", () => {
    expect(isRoomPollHistorySettingsVisible(makeContext())).toBe(false);
    expect(
      isRoomPollHistorySettingsVisible(
        makeContext({
          pollHistoryState: {
            is_supported: true,
            polls: [],
          },
        }),
      ),
    ).toBe(true);
  });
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
