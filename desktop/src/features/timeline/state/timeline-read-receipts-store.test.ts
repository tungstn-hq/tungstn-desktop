import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TimelineEventReadReceipts, TimelineView } from "@/core/types";
import {
  MAX_PENDING_DELTAS_PER_VIEW,
  makeTimelineView,
  timelineViewKey,
  useTimelineReadReceiptsStore,
} from "./timeline-read-receipts-store";
import { pruneInactiveTimelineCache } from "./timeline-store-lifecycle-cache";
import { buildInitialTimelineWindow, liveTimelineMode, type RoomTimeline } from "./timeline-room-state";

function summary(userIds: string[], totalCount = userIds.length): TimelineEventReadReceipts {
  return {
    readers: userIds.map((userId, index) => ({
      userId,
      displayName: `User ${index + 1}`,
      timestampMs: 1_700_000_000_000 - index * 1_000,
    })),
    totalCount,
  };
}

describe("timeline-read-receipts-store", () => {
  const roomView: TimelineView = makeTimelineView("client-1", "!room:example.org");
  const threadView: TimelineView = makeTimelineView("client-1", "!room:example.org", "$root");
  const otherRoomView: TimelineView = makeTimelineView("client-1", "!other:example.org");
  const otherClientView: TimelineView = makeTimelineView("client-2", "!room:example.org");

  beforeEach(() => {
    useTimelineReadReceiptsStore.getState().clearAll();
  });

  afterEach(() => {
    useTimelineReadReceiptsStore.getState().clearAll();
    vi.useRealTimers();
  });

  it("seeds initial receipts for both room and thread scopes independently", () => {
    const store = useTimelineReadReceiptsStore.getState();
    store.seedView(roomView, 1, {
      "$ev-1": summary(["@bob:example.org"]),
      "$empty": { readers: [], totalCount: 0 },
    });
    store.seedView(threadView, 4, {
      "$reply-1": summary(["@carol:example.org"]),
    });

    const byView = useTimelineReadReceiptsStore.getState().byView;
    expect(byView[timelineViewKey(roomView)]).toEqual({
      generation: 1,
      byEvent: { "$ev-1": summary(["@bob:example.org"]) },
    });
    expect(byView[timelineViewKey(threadView)]).toEqual({
      generation: 4,
      byEvent: { "$reply-1": summary(["@carol:example.org"]) },
    });
  });

  it("applies incremental deltas, deletes events when receipts === null, and preserves untouched references", () => {
    const store = useTimelineReadReceiptsStore.getState();
    const untouched = summary(["@dave:example.org"]);
    store.seedView(roomView, 2, {
      "$ev-1": summary(["@bob:example.org"]),
      "$ev-untouched": untouched,
    });

    const moved = summary(["@bob:example.org", "@carol:example.org"]);
    store.applyDeltas(roomView, 2, [
      { eventId: "$ev-1", receipts: null },
      { eventId: "$ev-2", receipts: moved },
    ]);

    const entry = useTimelineReadReceiptsStore.getState().byView[timelineViewKey(roomView)];
    expect(entry?.byEvent["$ev-1"]).toBeUndefined();
    expect(entry?.byEvent["$ev-2"]).toEqual(moved);
    expect(entry?.byEvent["$ev-untouched"]).toBe(untouched);
  });

  it("rejects stale generations on both applyDeltas and seedView", () => {
    const store = useTimelineReadReceiptsStore.getState();
    const initial = summary(["@bob:example.org"]);
    store.seedView(roomView, 5, { "$ev-1": initial });

    store.applyDeltas(roomView, 4, [
      { eventId: "$ev-1", receipts: null },
      { eventId: "$ev-stale", receipts: summary(["@stale:example.org"]) },
    ]);
    store.seedView(roomView, 4, { "$ev-old": summary(["@old:example.org"]) });

    const entry = useTimelineReadReceiptsStore.getState().byView[timelineViewKey(roomView)];
    expect(entry?.generation).toBe(5);
    expect(entry?.byEvent).toEqual({ "$ev-1": initial });
  });

  it("buffers deltas arriving before seedView for a newer generation and replays them on seed", () => {
    const store = useTimelineReadReceiptsStore.getState();
    store.applyDeltas(roomView, 7, [
      { eventId: "$ev-1", receipts: null },
      { eventId: "$ev-2", receipts: summary(["@bob:example.org"]) },
    ]);

    expect(useTimelineReadReceiptsStore.getState().byView[timelineViewKey(roomView)]).toBeUndefined();

    store.seedView(roomView, 7, {
      "$ev-1": summary(["@bob:example.org"]),
    });

    const entry = useTimelineReadReceiptsStore.getState().byView[timelineViewKey(roomView)];
    expect(entry?.generation).toBe(7);
    expect(entry?.byEvent["$ev-1"]).toBeUndefined();
    expect(entry?.byEvent["$ev-2"]).toEqual(summary(["@bob:example.org"]));
  });

  it("clears view, room, client, and all entries without leaking across switches", () => {
    const store = useTimelineReadReceiptsStore.getState();
    store.seedView(roomView, 1, { "$ev-1": summary(["@bob:example.org"]) });
    store.seedView(threadView, 1, { "$reply-1": summary(["@bob:example.org"]) });
    store.seedView(otherRoomView, 1, { "$ev-2": summary(["@bob:example.org"]) });
    store.seedView(otherClientView, 1, { "$ev-3": summary(["@bob:example.org"]) });

    store.clearView(threadView);
    expect(useTimelineReadReceiptsStore.getState().byView[timelineViewKey(threadView)]).toBeUndefined();
    expect(useTimelineReadReceiptsStore.getState().byView[timelineViewKey(roomView)]).toBeDefined();

    store.seedView(threadView, 2, { "$reply-2": summary(["@bob:example.org"]) });
    store.clearRoom("client-1", "!room:example.org");
    expect(useTimelineReadReceiptsStore.getState().byView[timelineViewKey(roomView)]).toBeUndefined();
    expect(useTimelineReadReceiptsStore.getState().byView[timelineViewKey(threadView)]).toBeUndefined();
    expect(useTimelineReadReceiptsStore.getState().byView[timelineViewKey(otherRoomView)]).toBeDefined();

    store.clearClient("client-1");
    expect(useTimelineReadReceiptsStore.getState().byView[timelineViewKey(otherRoomView)]).toBeUndefined();
    expect(useTimelineReadReceiptsStore.getState().byView[timelineViewKey(otherClientView)]).toBeDefined();

    store.clearAll();
    expect(useTimelineReadReceiptsStore.getState().byView).toEqual({});
  });

  it("coalesces repeated pre-seed deltas for the same eventId and caps buffered entries per view", () => {
    const store = useTimelineReadReceiptsStore.getState();

    // Repeated moves on the same event coalesce to the final delta value.
    store.applyDeltas(roomView, 10, [{ eventId: "$coalesced", receipts: summary(["@a:example.org"]) }]);
    store.applyDeltas(roomView, 10, [{ eventId: "$coalesced", receipts: summary(["@b:example.org"]) }]);
    store.applyDeltas(roomView, 10, [{ eventId: "$coalesced", receipts: null }]);

    // Push more than MAX_PENDING_DELTAS_PER_VIEW distinct events to verify bounded eviction.
    const totalEvents = MAX_PENDING_DELTAS_PER_VIEW + 5;
    for (let index = 0; index < totalEvents; index += 1) {
      store.applyDeltas(roomView, 10, [
        { eventId: `$ev-${index}`, receipts: summary([`@u${index}:example.org`]) },
      ]);
    }

    store.seedView(roomView, 10, {
      "$coalesced": summary(["@initial:example.org"]),
    });

    const byEvent = useTimelineReadReceiptsStore.getState().byView[timelineViewKey(roomView)]?.byEvent ?? {};
    // "$ev-0".."$ev-4" were evicted because total distinct entries exceeded MAX_PENDING_DELTAS_PER_VIEW.
    expect(byEvent["$ev-0"]).toBeUndefined();
    expect(byEvent["$ev-4"]).toBeUndefined();
    // Newest MAX_PENDING_DELTAS_PER_VIEW events are retained.
    expect(byEvent["$ev-5"]).toEqual(summary(["@u5:example.org"]));
    expect(byEvent[`$ev-${totalEvents - 1}`]).toEqual(summary([`@u${totalEvents - 1}:example.org`]));
    expect(Object.keys(byEvent).filter((id) => id.startsWith("$ev-"))).toHaveLength(
      MAX_PENDING_DELTAS_PER_VIEW,
    );
  });

  it("clears evicted room read receipts when pruneInactiveTimelineCache evicts rooms beyond cache cap", () => {
    const store = useTimelineReadReceiptsStore.getState();
    const roomIds = Array.from({ length: 7 }, (_, index) => `!room-${index}:example.org`);
    const roomKeys = roomIds.map((roomId) => `client-1:${roomId}`);

    for (const roomId of roomIds) {
      store.seedView(makeTimelineView("client-1", roomId), 1, {
        "$ev": summary(["@bob:example.org"]),
      });
    }

    const emptyTimeline = (): RoomTimeline => ({
      sourceItems: [],
      items: [],
      events: [],
      window: buildInitialTimelineWindow([], false, true),
      hitStart: false,
      hitEnd: true,
      lifecycle: "ready",
      mode: liveTimelineMode(),
      generation: 1,
    });

    let state = {
      timelines: Object.fromEntries(roomKeys.map((key) => [key, emptyTimeline()])),
      roomOrder: [...roomKeys],
      focusRequests: {},
    };

    pruneInactiveTimelineCache({
      setTimelineState: (updater) => {
        state = { ...state, ...updater(state) };
      },
      clearRoomQueues: vi.fn(),
      clearSkeletonRoomTimers: vi.fn(),
      cancelPendingTimelineClose: vi.fn(),
      unsubscribeTimeline: vi.fn(),
    });

    const evictedKey = timelineViewKey(makeTimelineView("client-1", roomIds[0]!));
    const retainedKey = timelineViewKey(makeTimelineView("client-1", roomIds[6]!));
    expect(useTimelineReadReceiptsStore.getState().byView[evictedKey]).toBeUndefined();
    expect(useTimelineReadReceiptsStore.getState().byView[retainedKey]).toBeDefined();
  });
});
