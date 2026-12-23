import { describe, expect, it } from "vitest";
import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { timelineItemId } from "@/features/timeline/model/timeline-normalize";
import { createSkeletonRange } from "../components/messages/skeleton-item";
import { buildTimelineItemsChange } from "./timeline-store-items";
import { liveTimelineMode, type RoomTimeline } from "./timeline-room-state";
import {
  appendLiveTimelineItems,
  createCappedTimelineWindowState,
  createTimelineWindowState,
  insertTimelineSkeletonRange,
  mergeNewerTimelineItems,
  mergeOlderTimelineItems,
  refreshTimelineWindowItems,
  removeTimelineSkeletonRange,
  serveAfterFromTimelineCache,
  serveBeforeFromTimelineCache,
  stageTimelineSkeletonRangeResolution,
  timelineWindowReachesLoadedEnd,
  timelineWindowReachesLoadedStart,
  unpaginateTimelineWindow,
} from "./timeline-window-controller";

function textEvent(id: string): TimelineEventData {
  return {
    timeline_item_id: id,
    event_or_transaction_id: id,
    remote_event_id: id,
    transaction_id: null,
    is_remote: true,
    local_send_state: null,
    sender_id: "@user:example.com",
    sender_name: "User",
    sender_avatar_url: null,
    timestamp: Number(id.replace(/\D/g, "")) || 0,
    content: { type: "Text", body: id, formatted_body: null, format: null },
    status: "Synced",
    is_edited: false,
    reactions: [],
    reply_to_event_id: null,
    reply_details: null,
    is_redacted: false,
    mentioned_user_ids: [],
    room_mention: false,
    raw_json: null,
  };
}

function item(id: string): TimelineItemData {
  return { type: "Event", event: textEvent(id) };
}

function ids(items: TimelineItemData[]): string[] {
  return items.map(timelineItemId);
}

function items(count: number): TimelineItemData[] {
  return Array.from({ length: count }, (_, index) => item(`$${index + 1}`));
}

function expectDisjoint(left: TimelineItemData[], right: TimelineItemData[]): void {
  const rightIds = new Set(ids(right));
  expect(ids(left).filter((id) => rightIds.has(id))).toEqual([]);
}

describe("timeline window controller", () => {
  it("creates a bounded live-edge first presentation in the authoritative window", () => {
    const state = createCappedTimelineWindowState(
      { items: items(100), hitStart: true, hitEnd: true },
      { maxRows: 32 },
    );

    expect(ids(state.activeItems)).toEqual(ids(items(100).slice(-32)));
    expect(ids(state.beforeCache)).toEqual(ids(items(100).slice(0, 68)));
    expect(state.afterCache).toEqual([]);
    expect(state.hitStart).toBe(false);
    expect(state.hitEnd).toBe(true);
  });

  it("centers a focused event in a bounded authoritative window", () => {
    const state = createCappedTimelineWindowState(
      { items: items(100), hitStart: true, hitEnd: true },
      { anchorToken: "$50", maxRows: 32 },
    );

    expect(ids(state.activeItems)).toEqual(ids(items(100).slice(33, 65)));
    expect(ids(state.beforeCache)).toEqual(ids(items(100).slice(0, 33)));
    expect(ids(state.afterCache)).toEqual(ids(items(100).slice(65)));
    expect(state.activeItems.some((entry) => timelineItemId(entry) === "$50")).toBe(true);
    expect(state.hitStart).toBe(false);
    expect(state.hitEnd).toBe(false);
  });

  it("creates capped live windows with older rows in the before cache", () => {
    const state = createCappedTimelineWindowState(
      { items: items(5), hitStart: true, hitEnd: true },
      { maxRows: 3, sideCacheMaxRows: 10 },
    );

    expect(ids(state.activeItems)).toEqual(["$3", "$4", "$5"]);
    expect(ids(state.beforeCache)).toEqual(["$1", "$2"]);
    expect(state.afterCache).toEqual([]);
    expect(state.hitStart).toBe(false);
    expect(state.hitEnd).toBe(true);
  });

  it("dedupes older merges and truncates far newer rows into after cache", () => {
    const initial = createTimelineWindowState({
      items: [item("$3"), item("$4"), item("$5")],
    });

    const state = mergeOlderTimelineItems(
      initial,
      [item("$1"), item("$2"), item("$3")],
      { maxRows: 4, sideCacheMaxRows: 10 },
    );

    expect(ids(state.activeItems)).toEqual(["$1", "$2", "$3", "$4"]);
    expect(ids(state.afterCache)).toEqual(["$5"]);
    expect(state.hitEnd).toBe(false);
    expect(state.itemsById.get("$1")).toBe(state.activeItems[0]);
  });

  it("lets default older merges grow until ScrollPanel unpagination marks excess", () => {
    const initial = createTimelineWindowState({
      items: items(5),
    });

    const state = mergeOlderTimelineItems(initial, [item("$0")]);

    expect(ids(state.activeItems)).toEqual(["$0", "$1", "$2", "$3", "$4", "$5"]);
    expect(state.beforeCache).toEqual([]);
    expect(state.afterCache).toEqual([]);
  });

  it("lets default newer merges grow until ScrollPanel unpagination marks excess", () => {
    const initial = createTimelineWindowState({
      items: items(5),
    });

    const state = mergeNewerTimelineItems(initial, [item("$6")]);

    expect(ids(state.activeItems)).toEqual(["$1", "$2", "$3", "$4", "$5", "$6"]);
    expect(state.beforeCache).toEqual([]);
    expect(state.afterCache).toEqual([]);
  });

  it("queues live appends in afterCache when scrolled up and appends to activeItems at the live edge", () => {
    const scrolledUp = {
      ...createTimelineWindowState({ items: [item("$1"), item("$2")], hitStart: true, hitEnd: true }),
      afterCache: [item("$3"), item("$4")],
    };
    const queued = appendLiveTimelineItems(scrolledUp, [item("$5")]);
    expect(ids(queued.activeItems)).toEqual(["$1", "$2"]);
    expect(ids(queued.afterCache)).toEqual(["$3", "$4", "$5"]);
    expect(queued.sequence).toBe(scrolledUp.sequence + 1);

    const capped = appendLiveTimelineItems(scrolledUp, [item("$5"), item("$6")], { sideCacheMaxRows: 3 });
    expect(ids(capped.activeItems)).toEqual(["$1", "$2"]);
    expect(ids(capped.afterCache)).toEqual(["$3", "$4", "$5"]);

    const atLiveEdge = createTimelineWindowState({ items: [item("$1"), item("$2")], hitStart: true, hitEnd: true });
    const live = appendLiveTimelineItems(atLiveEdge, [item("$3")]);
    expect(ids(live.activeItems)).toEqual(["$1", "$2", "$3"]);
    expect(live.afterCache).toEqual([]);
  });

  it("routes pure live appends in buildTimelineItemsChange without jumping ahead of afterCache or capped tails", () => {
    const loaded = items(4);
    const scrolledRoom: RoomTimeline = {
      items: loaded,
      events: loaded.map((entry) => (entry.type === "Event" ? entry.event : null!)),
      window: {
        ...createTimelineWindowState({ items: loaded.slice(0, 2), hitStart: true, hitEnd: true }),
        afterCache: loaded.slice(2),
      },
      hitStart: true,
      hitEnd: false,
      lifecycle: "ready",
      mode: liveTimelineMode(),
    };
    const appended = [...loaded, item("$5")];
    const nextScrolled = buildTimelineItemsChange("acct:!room", scrolledRoom, appended);
    expect(ids(nextScrolled.window.activeItems)).toEqual(["$1", "$2"]);
    expect(ids(nextScrolled.window.afterCache)).toEqual(["$3", "$4", "$5"]);
    expect(nextScrolled.hitEnd).toBe(false);

    // When afterCache was previously capped and no longer reaches current.items' tail, keep afterCache contiguous.
    const gappedRoom: RoomTimeline = {
      ...scrolledRoom,
      window: {
        ...scrolledRoom.window,
        afterCache: [item("$3")],
      },
    };
    const nextGapped = buildTimelineItemsChange("acct:!room", gappedRoom, appended);
    expect(ids(nextGapped.window.activeItems)).toEqual(["$1", "$2"]);
    expect(ids(nextGapped.window.afterCache)).toEqual(["$3"]);
    expect(ids(nextGapped.items)).toEqual(["$1", "$2", "$3", "$4", "$5"]);
    expect(nextGapped.hitEnd).toBe(false);

    // At the live edge (afterCache empty and activeItems ends at current.items tail), append directly to activeItems.
    const liveRoom: RoomTimeline = {
      ...scrolledRoom,
      window: createTimelineWindowState({ items: loaded, hitStart: true, hitEnd: true }),
      hitEnd: true,
    };
    const nextLive = buildTimelineItemsChange("acct:!room", liveRoom, appended);
    expect(ids(nextLive.window.activeItems)).toEqual(["$1", "$2", "$3", "$4", "$5"]);
    expect(nextLive.window.afterCache).toEqual([]);
    expect(nextLive.hitEnd).toBe(true);
  });

  it("truncates far older rows into before cache while moving newer", () => {
    const initial = createTimelineWindowState({
      items: [item("$1"), item("$2"), item("$3")],
    });

    const state = mergeNewerTimelineItems(
      initial,
      [item("$3"), item("$4"), item("$5")],
      { maxRows: 4, sideCacheMaxRows: 10 },
    );

    expect(ids(state.activeItems)).toEqual(["$2", "$3", "$4", "$5"]);
    expect(ids(state.beforeCache)).toEqual(["$1"]);
    expect(state.hitStart).toBe(false);
  });

  it("serves matching before and after cursors from side caches", () => {
    const initial = createTimelineWindowState({
      items: [item("$3"), item("$4")],
    });
    const cached = {
      ...initial,
      beforeCache: [item("$1"), item("$2")],
      afterCache: [item("$5"), item("$6")],
    };

    const before = serveBeforeFromTimelineCache(cached, "$3", 1, { maxRows: 4 });
    expect(before).not.toBeNull();
    expect(ids(before!.servedItems)).toEqual(["$2"]);
    expect(ids(before!.state.activeItems)).toEqual(["$2", "$3", "$4"]);
    expect(ids(before!.state.beforeCache)).toEqual(["$1"]);

    const after = serveAfterFromTimelineCache(before!.state, "$4", 2, { maxRows: 4 });
    expect(after).not.toBeNull();
    expect(ids(after!.servedItems)).toEqual(["$5", "$6"]);
    expect(ids(after!.state.activeItems)).toEqual(["$3", "$4", "$5", "$6"]);
    expect(ids(after!.state.beforeCache)).toEqual(["$1", "$2"]);
    expect(ids(after!.state.afterCache)).toEqual([]);
  });

  it("detects loaded items outside the active window even when side caches are empty", () => {
    const loadedItems = items(6);
    const middle = createTimelineWindowState({
      items: loadedItems.slice(2, 4),
      hitStart: true,
      hitEnd: true,
    });

    expect(timelineWindowReachesLoadedStart(middle, loadedItems)).toBe(false);
    expect(timelineWindowReachesLoadedEnd(middle, loadedItems)).toBe(false);

    const atLoadedEnd = createTimelineWindowState({
      items: loadedItems.slice(2),
      hitStart: false,
      hitEnd: true,
    });

    expect(timelineWindowReachesLoadedStart(atLoadedEnd, loadedItems)).toBe(false);
    expect(timelineWindowReachesLoadedEnd(atLoadedEnd, loadedItems)).toBe(true);
  });

  it("misses side caches when cursors do not match active boundaries", () => {
    const state = {
      ...createTimelineWindowState({ items: [item("$2"), item("$3")] }),
      beforeCache: [item("$1")],
      afterCache: [item("$4")],
    };

    expect(serveBeforeFromTimelineCache(state, "$missing")).toBeNull();
    expect(serveAfterFromTimelineCache(state, "$missing")).toBeNull();
  });

  it("unpaginates old and new active rows around a marker token", () => {
    const state = createTimelineWindowState({ items: items(100), hitStart: true, hitEnd: true });

    const withoutOlder = unpaginateTimelineWindow(state, true, "date:$10");
    expect(ids(withoutOlder.activeItems).slice(0, 3)).toEqual(["$11", "$12", "$13"]);
    expect(ids(withoutOlder.beforeCache)).toEqual(items(10).map(timelineItemId));
    expect(withoutOlder.hitStart).toBe(true);

    const withoutNewer = unpaginateTimelineWindow(state, false, "$91");
    expect(ids(withoutNewer.activeItems).slice(-3)).toEqual(["$88", "$89", "$90"]);
    expect(ids(withoutNewer.afterCache)).toEqual(items(100).slice(90).map(timelineItemId));
    expect(withoutNewer.hitEnd).toBe(true);
  });

  it("keeps side caches deduped and disjoint from active rows while unpaginating", () => {
    const activeItems = items(100);
    const polluted = {
      ...createTimelineWindowState({ items: activeItems, hitStart: true, hitEnd: true }),
      beforeCache: activeItems.slice(0, 20),
      afterCache: activeItems.slice(90),
    };

    const withoutOlder = unpaginateTimelineWindow(
      polluted,
      true,
      "$20",
      { sideCacheMaxRows: 200 },
    );
    expect(ids(withoutOlder.beforeCache)).toEqual(ids(activeItems.slice(0, 20)));
    expect(new Set(ids(withoutOlder.beforeCache)).size).toBe(withoutOlder.beforeCache.length);
    expectDisjoint(withoutOlder.beforeCache, withoutOlder.activeItems);

    const withoutNewer = unpaginateTimelineWindow(
      polluted,
      false,
      "$81",
      { sideCacheMaxRows: 200 },
    );
    expect(ids(withoutNewer.afterCache)).toEqual(ids(activeItems.slice(80)));
    expect(new Set(ids(withoutNewer.afterCache)).size).toBe(withoutNewer.afterCache.length);
    expectDisjoint(withoutNewer.afterCache, withoutNewer.activeItems);
  });

  it("cleans refreshed side caches against active rows and each other", () => {
    const state = {
      ...createTimelineWindowState({ items: [item("$1"), item("$2"), item("$3")] }),
      beforeCache: [item("$0"), item("$1"), item("$0")],
      afterCache: [item("$2"), item("$4"), item("$4"), item("$0")],
    };

    const refreshed = refreshTimelineWindowItems(
      state,
      [item("$0"), item("$1"), item("$2"), item("$3"), item("$4")],
    );

    expect(ids(refreshed.beforeCache)).toEqual(["$0"]);
    expect(ids(refreshed.afterCache)).toEqual(["$4"]);
    expectDisjoint(refreshed.beforeCache, refreshed.activeItems);
    expectDisjoint(refreshed.afterCache, refreshed.activeItems);
    expectDisjoint(refreshed.beforeCache, refreshed.afterCache);
  });

  it("tracks skeleton ranges as frontend-only active rows", () => {
    const range = createSkeletonRange({
      id: "range-before",
      direction: "before",
      reason: "scrollbar-drag",
      rowCount: 2,
    });
    const initial = createTimelineWindowState({ items: [item("$1"), item("$2")] });

    const withRange = insertTimelineSkeletonRange(initial, range, "before");
    expect(withRange.activeRows[0]).toEqual({ kind: "skeleton-range", range });
    expect(withRange.skeletonRanges.get("range-before")).toBe(range);
    expect(withRange.activeItems).toHaveLength(2);

    const removed = removeTimelineSkeletonRange(withRange, "range-before");
    expect(removed.activeRows.map((row) => row.kind)).toEqual(["item", "item"]);
    expect(removed.skeletonRanges.has("range-before")).toBe(false);
  });

  it("stages resolved items on a skeleton range without replacing active rows", () => {
    const range = createSkeletonRange({
      id: "range-before",
      direction: "before",
      reason: "scrollbar-drag",
      rowCount: 2,
    });
    const initial = insertTimelineSkeletonRange(
      createTimelineWindowState({ items: [item("$3")] }),
      range,
      "before",
    );

    const staged = stageTimelineSkeletonRangeResolution(initial, "range-before", [item("$1"), item("$2")]);

    const stagedRange = staged.skeletonRanges.get("range-before");
    expect(stagedRange?.status).toBe("resolved");
    expect(ids(stagedRange?.resolvedItems ?? [])).toEqual(["$1", "$2"]);
    expect(staged.activeRows[0]).toEqual({ kind: "skeleton-range", range: stagedRange });
    expect(ids(staged.activeItems)).toEqual(["$3"]);
  });
});
