import { describe, expect, it, vi } from "vitest";
import { handlePresenceEvent } from "@/core/events/handlers/presence";
import { handleTimelineEvent } from "@/core/events/handlers/timeline";
import { MemberPresence, type AppEvent } from "@/core/types";
import * as avatarCache from "@/shared/avatar-cache";
import { textEvent } from "./event-handlers-test-fixtures";

describe("timeline and presence event handlers", () => {
  it("applies timeline diffs and marks recent senders online", () => {
    const applyDiffs = vi.fn();
    const setPresence = vi.fn();
    const now = Date.now();
    const event: AppEvent = {
      domain: "TimelineUpdate",
      payload: { generation: 42,
        client_id: "client",
        room_id: "!room:example.com",
        diffs: [
          {
            op: "Append",
            values: [
              {
                type: "Event",
                event: textEvent("$recent", "@alice:example.com", now - 1_000),
              },
            ],
          },
          {
            op: "PushBack",
            value: {
              type: "Event",
              event: textEvent("$old", "@bob:example.com", now - 10 * 60_000),
            },
          },
        ],
      },
    };

    const handled = handleTimelineEvent(event, {
      applyDiffs,
      setPresence,
    });

    expect(handled).toBe(true);
    expect(applyDiffs).toHaveBeenCalledWith(
      "client",
      "!room:example.com",
      event.payload.diffs,
      42,
    );
    expect(setPresence).toHaveBeenCalledTimes(1);
    expect(setPresence).toHaveBeenCalledWith(
      "@alice:example.com",
      MemberPresence.Online,
      5 * 60_000,
    );
  });

  it("updates typing and presence state from presence events", () => {
    const setTypingUsers = vi.fn();
    const setPresence = vi.fn();

    expect(
      handlePresenceEvent(
        {
          domain: "TypingChanged",
          payload: {
            client_id: "client",
            room_id: "!room:example.com",
            user_ids: ["@alice:example.com", "@bob:example.com"],
          },
        },
        { setTypingUsers, setPresence },
      ),
    ).toBe(true);
    expect(setTypingUsers).toHaveBeenCalledWith("!room:example.com", [
      "@alice:example.com",
      "@bob:example.com",
    ]);
    expect(setPresence).toHaveBeenCalledTimes(2);

    expect(
      handlePresenceEvent(
        {
          domain: "PresenceChanged",
          payload: {
            client_id: "client",
            user_id: "@carol:example.com",
            presence: MemberPresence.Unavailable,
          },
        },
        { setTypingUsers, setPresence },
      ),
    ).toBe(true);
    expect(setPresence).toHaveBeenLastCalledWith(
      "@carol:example.com",
      MemberPresence.Unavailable,
      null,
    );
  });

  it("preloads sender avatars for thread timeline diffs without marking room presence", () => {
    const preloadSpy = vi.spyOn(avatarCache, "preloadAvatar").mockImplementation(() => {});
    const applyThreadDiffs = vi.fn();
    const applyDiffs = vi.fn();
    const setPresence = vi.fn();
    const avatarEvent = {
      ...textEvent("$reply", "@alice:example.com", Date.now()),
      sender_avatar_url: "mxc://example.com/alice",
    };

    try {
      const handled = handleTimelineEvent(
        {
          domain: "TimelineUpdate",
          payload: {
            client_id: "client",
            room_id: "!room:example.com",
            scope: { kind: "thread", root_event_id: "$root" },
            generation: 7,
            diffs: [{ op: "PushBack", value: { type: "Event", event: avatarEvent } }],
          },
        },
        { applyThreadDiffs, applyDiffs, setPresence },
      );

      expect(handled).toBe(true);
      expect(preloadSpy).toHaveBeenCalledWith("mxc://example.com/alice", {
        clientId: "client",
        size: "lg",
      });
      expect(applyThreadDiffs).toHaveBeenCalledOnce();
      expect(applyDiffs).not.toHaveBeenCalled();
      expect(setPresence).not.toHaveBeenCalled();
    } finally {
      preloadSpy.mockRestore();
    }
  });

  it("routes TimelineReadReceiptsUpdated without preloading avatars, mutating diffs, or marking senders online", () => {
    const preloadSpy = vi.spyOn(avatarCache, "preloadAvatar").mockImplementation(() => {});
    const applyReadReceiptsUpdated = vi.fn();
    const applyThreadDiffs = vi.fn();
    const applyDiffs = vi.fn();
    const setPresence = vi.fn();
    const view = {
      clientId: "client",
      roomId: "!room:example.com",
      scope: { kind: "room" as const },
    };
    const updates = [
      {
        eventId: "$msg-1",
        receipts: {
          readers: [
            {
              userId: "@bob:example.com",
              displayName: "Bob",
              avatarUrl: "mxc://example.com/bob",
              timestampMs: Date.now(),
            },
          ],
          totalCount: 1,
        },
      },
      {
        eventId: "$msg-0",
        receipts: null,
      },
    ];

    try {
      const handled = handleTimelineEvent(
        {
          domain: "TimelineReadReceiptsUpdated",
          payload: {
            view,
            generation: 9,
            updates,
          },
        },
        { applyReadReceiptsUpdated, applyThreadDiffs, applyDiffs, setPresence },
      );

      expect(handled).toBe(true);
      expect(applyReadReceiptsUpdated).toHaveBeenCalledWith(view, 9, updates);
      expect(preloadSpy).not.toHaveBeenCalled();
      expect(applyDiffs).not.toHaveBeenCalled();
      expect(applyThreadDiffs).not.toHaveBeenCalled();
      expect(setPresence).not.toHaveBeenCalled();
    } finally {
      preloadSpy.mockRestore();
    }
  });
});
