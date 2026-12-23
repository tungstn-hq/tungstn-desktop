import { describe, expect, it } from "vitest";
import {
  RoomType,
  type Permissions,
  type RoomBridgeState,
  type RoomKnockRequests,
  type RoomPollHistoryState,
  type RoomSummary,
} from "@/core/types";
import { resolveSettingsTabs } from "@/shared/settings-shell";
import type { RoomSettingsContext } from "./context/room-settings-context";
import { roomSettingsTabs } from "./registry";

describe("room settings registry", () => {
  it("hides conditional tabs when advanced state is not relevant", () => {
    const resolved = resolveSettingsTabs(roomSettingsTabs, makeContext());

    expect(resolved.map((tab) => tab.id)).not.toContain("advanced");
  });

  it("shows the Advanced tab when an upgrade action is available", () => {
    const resolved = resolveSettingsTabs(
      roomSettingsTabs,
      makeContext({
        capabilities: {
          roomVersions: {
            default_version: "11",
            available: [{ version: "11", stability: "Stable" }],
          },
        },
        permissions: { ...makePermissions(), can_upgrade_room: true },
      }),
    );

    expect(resolved.map((tab) => tab.id)).toContain("advanced");
  });

  it("shows the Access Requests tab when access requests are pending", () => {
    const resolved = resolveSettingsTabs(
      roomSettingsTabs,
      makeContext({ knockRequests: makeKnockRequests() }),
    );

    expect(resolved.map((tab) => tab.id)).toContain("access-requests");
  });

  it("shows Access Requests on knock load error for non-direct rooms and hides it for direct rooms", () => {
    const nonDirect = resolveSettingsTabs(
      roomSettingsTabs,
      makeContext({
        knockRequests: null,
        knockRequestsError: "Homeserver error",
        room: makeRoom({ is_direct: false }),
      }),
    );
    expect(nonDirect.map((tab) => tab.id)).toContain("access-requests");

    const direct = resolveSettingsTabs(
      roomSettingsTabs,
      makeContext({
        knockRequests: null,
        knockRequestsError: "Homeserver error",
        room: makeRoom({ is_direct: true }),
      }),
    );
    expect(direct.map((tab) => tab.id)).not.toContain("access-requests");
  });

  it("shows the Bridges tab when bridge state events exist", () => {
    const resolved = resolveSettingsTabs(
      roomSettingsTabs,
      makeContext({ bridgeState: makeBridgeState() }),
    );

    expect(resolved.map((tab) => tab.id)).toContain("bridges");
  });

  it("shows the Poll History tab when poll history is supported", () => {
    const resolved = resolveSettingsTabs(
      roomSettingsTabs,
      makeContext({ pollHistoryState: makePollHistoryState() }),
    );

    expect(resolved.map((tab) => tab.id)).toContain("poll-history");
  });

  it("shows the Advanced tab when developer mode is enabled", () => {
    const resolved = resolveSettingsTabs(
      roomSettingsTabs,
      makeContext({
        preferences: {
          developerMode: true,
        },
      }),
    );

    expect(resolved.map((tab) => tab.id)).toContain("advanced");
  });
});

function makeContext(
  overrides: Partial<RoomSettingsContext> = {},
): RoomSettingsContext {
  return {
    capabilities: {
      roomVersions: {
        default_version: "10",
        available: [{ version: "10", stability: "Stable" }],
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
    permissions: { ...makePermissions(), can_upgrade_room: false },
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

function makeBridgeState(): RoomBridgeState {
  return {
    events: [
      {
        bridgebot: "@bridge:example.org",
        channel: {
          avatar_url: null,
          display_name: "General",
          external_url: null,
          id: "general",
        },
        creator: null,
        event_type: "m.bridge",
        network: null,
        protocol: {
          avatar_url: null,
          display_name: "Discord",
          external_url: null,
          id: "discord",
        },
        sender: "@bridge:example.org",
        state_key: "@bridge:example.org",
      },
    ],
  };
}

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
        reason: null,
        timestamp: 1,
        user_id: "@requester:example.org",
      },
    ],
  };
}

function makePollHistoryState(): RoomPollHistoryState {
  return {
    is_supported: true,
    polls: [
      {
        answers: [],
        event_id: "$poll",
        has_ended: false,
        question: "Deploy today?",
        response_count: 0,
        sender_id: "@sender:example.org",
        timestamp: 1,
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
