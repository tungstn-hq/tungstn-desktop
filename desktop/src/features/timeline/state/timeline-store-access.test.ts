// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it } from "vitest";
import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { useThreadReader } from "./thread-reader";
import { roomTimelineFromItems } from "./timeline-room-state";
import { timelineRoomKey, useTimelineStore } from "./timeline-store";
import { buildTimelineRoomViewState, useNotificationTimelineScope } from "./timeline-store-access";

function timelineEvent(eventId: string): TimelineEventData {
  return {
    remote_event_id: eventId,
    event_or_transaction_id: eventId,
  } as TimelineEventData;
}

function eventItem(event: TimelineEventData): TimelineItemData {
  return { type: "Event", event } as TimelineItemData;
}

describe("buildTimelineRoomViewState", () => {
  it("returns stable empty live state when the room has no loaded timeline", () => {
    const state = buildTimelineRoomViewState({ roomId: "!room:example.com" });

    expect(state.items).toEqual([]);
    expect(state.events).toEqual([]);
    expect(state.renderItems).toBe(state.items);
    expect(state.renderEvents).toBe(state.events);
    expect(state.isRefreshing).toBe(true);
    expect(state.presentationPending).toBe(true);
    expect(state.backPaginating).toBe(false);
    expect(state.forwardPaginating).toBe(false);
    expect(state.hitStart).toBe(false);
    expect(state.hitEnd).toBe(true);
    expect(state.mode).toEqual({ kind: "live" });
    expect(state.isViewingHistory).toBe(false);
    expect(state.focusedEventId).toBeNull();
    expect(state.viewKey).toBe("!room:example.com:live");
    expect(state.focusRequest).toBeUndefined();
  });

  it.each([
    ["cold-opening", true, true],
    ["warm-refreshing", true, false],
    ["ready", false, false],
  ] as const)(
    "maps %s lifecycle to refresh and presentation state",
    (lifecycle, isRefreshing, presentationPending) => {
      const state = buildTimelineRoomViewState({
        roomId: "!room:example.com",
        timeline: {
          items: [],
          events: [],
          window: {
            activeItems: [],
            activeEvents: [],
            loadingBefore: false,
            loadingAfter: false,
          },
          hitStart: true,
          hitEnd: true,
          lifecycle,
          mode: { kind: "live" },
        },
      });

      expect(state.isRefreshing).toBe(isRefreshing);
      expect(state.presentationPending).toBe(presentationPending);
    },
  );

  it("derives focused history state from the loaded timeline window", () => {
    const visibleEvent = timelineEvent("$visible");
    const cachedEvent = timelineEvent("$cached");
    const visibleItem = eventItem(visibleEvent);
    const cachedItem = eventItem(cachedEvent);
    const focusRequest = { eventId: "$visible", nonce: 3 };

    const state = buildTimelineRoomViewState({
      roomId: "!room:example.com",
      timeline: {
        items: [cachedItem, visibleItem],
        events: [cachedEvent, visibleEvent],
        window: {
          activeItems: [visibleItem],
          activeEvents: [visibleEvent],
          loadingBefore: true,
          loadingAfter: false,
        },
        hitStart: true,
        hitEnd: false,
        lifecycle: "warm-refreshing",
        mode: { kind: "event", eventId: "$visible" },
      },
      focusRequest,
    });

    expect(state.items).toEqual([cachedItem, visibleItem]);
    expect(state.events).toEqual([cachedEvent, visibleEvent]);
    expect(state.renderItems).toEqual([visibleItem]);
    expect(state.renderEvents).toEqual([visibleEvent]);
    expect(state.isRefreshing).toBe(true);
    expect(state.presentationPending).toBe(false);
    expect(state.backPaginating).toBe(true);
    expect(state.forwardPaginating).toBe(false);
    expect(state.hitStart).toBe(true);
    expect(state.hitEnd).toBe(false);
    expect(state.isViewingHistory).toBe(true);
    expect(state.focusedEventId).toBe("$visible");
    expect(state.viewKey).toBe("!room:example.com:event:$visible");
    expect(state.focusRequest).toBe(focusRequest);
  });
});

describe("useNotificationTimelineScope", () => {
  beforeEach(() => {
    useTimelineStore.getState().clearAll();
    useThreadReader.setState({ reader: null });
  });

  it("reports activeThreadRootId only when the thread reader is ready and matches the active parent generation", async () => {
    let latest: { activeThreadRootId: string | null } = { activeThreadRootId: null };
    function ScopeHarness({ clientId, roomId }: { clientId: string | null; roomId: string | null }) {
      latest = useNotificationTimelineScope(clientId, roomId);
      return null;
    }

    const container = document.createElement("div");
    const root = createRoot(container);
    const key = timelineRoomKey("c1", "!r1:example.org");

    try {
      await act(async () => {
        root.render(createElement(ScopeHarness, { clientId: "c1", roomId: "!r1:example.org" }));
      });
      expect(latest).toEqual({ activeThreadRootId: null });

      // Room timeline ready at generation 3 while thread reader is still opening (no generation).
      await act(async () => {
        useTimelineStore.setState({
          timelines: {
            [key]: {
              ...roomTimelineFromItems({ items: [], hitStart: true, hitEnd: true, mode: { kind: "live" } }),
              generation: 3,
            },
          },
        });
        useThreadReader.setState({
          reader: {
            target: {
              clientId: "c1",
              roomId: "!r1:example.org",
              scope: { kind: "thread", root_event_id: "$root1" },
              parentGeneration: 3,
            },
            items: [],
            paging: false,
            hitStart: false,
          },
        });
      });
      expect(latest).toEqual({ activeThreadRootId: null });

      // Thread reader becomes ready (generation 10).
      await act(async () => {
        useThreadReader.setState(({ reader }) => ({
          reader: reader ? { ...reader, generation: 10 } : null,
        }));
      });
      expect(latest).toEqual({ activeThreadRootId: "$root1" });

      // Mismatched room returns null without mutating reader state.
      await act(async () => {
        root.render(createElement(ScopeHarness, { clientId: "c1", roomId: "!other:example.org" }));
      });
      expect(latest).toEqual({ activeThreadRootId: null });
      await act(async () => {
        root.render(createElement(ScopeHarness, { clientId: "c1", roomId: "!r1:example.org" }));
      });
      expect(latest).toEqual({ activeThreadRootId: "$root1" });

      // Parent generation advances -> stale thread scope resets to null.
      await act(async () => {
        useTimelineStore.setState({
          timelines: {
            [key]: {
              ...roomTimelineFromItems({ items: [], hitStart: true, hitEnd: true, mode: { kind: "live" } }),
              generation: 4,
            },
          },
        });
      });
      expect(latest).toEqual({ activeThreadRootId: null });

      // Reopen on generation 4, then close -> returns to null.
      await act(async () => {
        useThreadReader.setState({
          reader: {
            target: {
              clientId: "c1",
              roomId: "!r1:example.org",
              scope: { kind: "thread", root_event_id: "$root1" },
              parentGeneration: 4,
            },
            generation: 11,
            items: [],
            paging: false,
            hitStart: false,
          },
        });
      });
      expect(latest).toEqual({ activeThreadRootId: "$root1" });

      await act(async () => {
        useThreadReader.setState({ reader: null });
      });
      expect(latest).toEqual({ activeThreadRootId: null });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
