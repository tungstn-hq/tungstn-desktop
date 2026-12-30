// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomNotificationState } from "@/core/types";

const bridgeMocks = vi.hoisted(() => ({
  updateNotificationMainContext: vi.fn(),
  onInboxMentions: vi.fn(() => () => {}),
  activeThreadRootId: null as string | null,
  useNotificationTimelineScope: vi.fn(),
}));

vi.mock("@/core/bridge/events", async (original) => ({
  ...(await original<typeof import("@/core/bridge/events")>()),
  updateNotificationMainContext: bridgeMocks.updateNotificationMainContext,
  onInboxMentions: bridgeMocks.onInboxMentions,
}));

vi.mock("@/features/timeline", async (original) => ({
  ...(await original<typeof import("@/features/timeline")>()),
  useNotificationTimelineScope: (clientId: string | null, roomId: string | null) => {
    bridgeMocks.useNotificationTimelineScope(clientId, roomId);
    return { activeThreadRootId: bridgeMocks.activeThreadRootId };
  },
}));

import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import {
  MAX_APP_BADGE_COUNT,
  getAppBadgeCount,
  useNotificationMainContextSync,
} from "./notification-main-sync";

function room(
  overrides: Partial<RoomNotificationState> = {},
): RoomNotificationState {
  return {
    client_id: "client-a",
    room_id: "!room:example.org",
    unread_count: 0,
    notification_count: 0,
    highlight_count: 0,
    is_direct: false,
    push_rule: "Notify",
    ...overrides,
  };
}

describe("getAppBadgeCount", () => {
  it("counts active-client rooms with unread or highlight state", () => {
    expect(getAppBadgeCount("client-a", {
      "client-a:!one:example.org": room({
        room_id: "!one:example.org",
        unread_count: 4,
      }),
      "client-a:!two:example.org": room({
        room_id: "!two:example.org",
        highlight_count: 1,
      }),
      "client-a:!read:example.org": room({
        room_id: "!read:example.org",
      }),
      "client-b:!other:example.org": room({
        client_id: "client-b",
        room_id: "!other:example.org",
        unread_count: 9,
      }),
    })).toBe(2);
  });

  it("clears the badge when there is no active client", () => {
    expect(getAppBadgeCount(null, {
      "client-a:!one:example.org": room({ unread_count: 1 }),
    })).toBe(0);
  });

  it("caps very large badge counts", () => {
    const rooms = Object.fromEntries(
      Array.from({ length: MAX_APP_BADGE_COUNT + 1 }, (_, index) => [
        `client-a:!room-${index}:example.org`,
        room({
          room_id: `!room-${index}:example.org`,
          unread_count: 1,
        }),
      ]),
    );

    expect(getAppBadgeCount("client-a", rooms)).toBe(MAX_APP_BADGE_COUNT);
  });

  it("skips DontNotify rooms and counts MentionsOnly rooms only when highlight_count > 0", () => {
    expect(getAppBadgeCount("client-a", {
      "client-a:!muted:example.org": room({
        room_id: "!muted:example.org",
        unread_count: 5,
        highlight_count: 2,
        push_rule: "DontNotify",
      }),
      "client-a:!mentions-no-hl:example.org": room({
        room_id: "!mentions-no-hl:example.org",
        unread_count: 4,
        highlight_count: 0,
        push_rule: "MentionsOnly",
      }),
      "client-a:!mentions-hl:example.org": room({
        room_id: "!mentions-hl:example.org",
        unread_count: 4,
        highlight_count: 1,
        push_rule: "MentionsOnly",
      }),
      "client-a:!notify:example.org": room({
        room_id: "!notify:example.org",
        unread_count: 1,
        highlight_count: 0,
        push_rule: "Notify",
      }),
    })).toBe(2);
  });
});

describe("useNotificationMainContextSync", () => {
  function SyncHarness() {
    useNotificationMainContextSync();
    return null;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    bridgeMocks.activeThreadRootId = null;
    useClientStore.setState({ activeClientId: null, clientIds: [], myProfile: null });
    useRoomStore.setState({ rooms: [], activeRoomId: null, hasInitialized: true });
  });

  it("emits the exact 4-field context without threadReaderEnabled across scope and focus changes", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    useClientStore.setState({ activeClientId: "c1", clientIds: ["c1"] });
    useRoomStore.setState({ activeRoomId: "!r1:example.org" });

    const assertFourFieldPayload = (payload: Record<string, unknown>, expectedThreadRootId: string | null) => {
      expect(Object.keys(payload).sort()).toEqual([
        "activeClientId",
        "activeRoomId",
        "activeThreadRootId",
        "windowFocused",
      ]);
      expect("threadReaderEnabled" in payload).toBe(false);
      expect(payload.activeClientId).toBe("c1");
      expect(payload.activeRoomId).toBe("!r1:example.org");
      expect(payload.activeThreadRootId).toBe(expectedThreadRootId);
      expect(typeof payload.windowFocused).toBe("boolean");
    };

    try {
      await act(async () => {
        root.render(createElement(SyncHarness));
      });
      expect(bridgeMocks.useNotificationTimelineScope).toHaveBeenLastCalledWith("c1", "!r1:example.org");
      assertFourFieldPayload(bridgeMocks.updateNotificationMainContext.mock.calls.at(-1)?.[0], null);

      bridgeMocks.activeThreadRootId = "$root1";
      await act(async () => {
        root.render(createElement(SyncHarness));
      });
      assertFourFieldPayload(bridgeMocks.updateNotificationMainContext.mock.calls.at(-1)?.[0], "$root1");

      const callsBeforeBlur = bridgeMocks.updateNotificationMainContext.mock.calls.length;
      await act(async () => {
        window.dispatchEvent(new Event("blur"));
      });
      expect(bridgeMocks.updateNotificationMainContext.mock.calls.length).toBeGreaterThan(callsBeforeBlur);
      assertFourFieldPayload(bridgeMocks.updateNotificationMainContext.mock.calls.at(-1)?.[0], "$root1");

      bridgeMocks.activeThreadRootId = null;
      await act(async () => {
        root.render(createElement(SyncHarness));
      });
      assertFourFieldPayload(bridgeMocks.updateNotificationMainContext.mock.calls.at(-1)?.[0], null);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
