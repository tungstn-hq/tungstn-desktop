import { describe, expect, it } from "vitest";
import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { createTimelineWindowState } from "./timeline-window-controller";
import {
  buildTimelineWindow,
  canReuseLiveTimelinePresentation,
  detectPureItemAppend,
  eventTimelineMode,
  liveTimelineMode,
  roomTimelineFromItems,
  serveAfterFromLoadedTimelineItems,
  serveBeforeFromLoadedTimelineItems,
  syncTimelineWindowMeta,
  timelineBoundaryFlagsFromWindow,
  timelineLifecycleIsRefreshing,
  timelineContainsEventId,
  timelinePresentationIsPending,
  touchRoomOrder,
} from "./timeline-room-state";

function eventItem(id: string): TimelineItemData {
  return {
    type: "Event",
    event: {
      timeline_item_id: id,
      event_or_transaction_id: id,
      remote_event_id: id,
    } as TimelineEventData,
  };
}

describe("timeline room state", () => {
  it("moves touched room keys to the end of the order", () => {
    expect(touchRoomOrder(["a", "b", "c"], "b")).toEqual(["a", "c", "b"]);
    expect(touchRoomOrder(["a"], "b")).toEqual(["a", "b"]);
  });

  it("creates timeline modes", () => {
    expect(liveTimelineMode()).toEqual({ kind: "live" });
    expect(eventTimelineMode("$event")).toEqual({ kind: "event", eventId: "$event" });
  });

  it("derives refresh and presentation state from lifecycle", () => {
    expect(timelineLifecycleIsRefreshing("cold-opening")).toBe(true);
    expect(timelineLifecycleIsRefreshing("warm-refreshing")).toBe(true);
    expect(timelineLifecycleIsRefreshing("ready")).toBe(false);
    expect(timelinePresentationIsPending("cold-opening")).toBe(true);
    expect(timelinePresentationIsPending("warm-refreshing")).toBe(false);
    expect(timelinePresentationIsPending("ready")).toBe(false);
  });

  it("reuses only resolved live snapshots with content or confirmed start for normal opens", () => {
    const emptyLive = roomTimelineFromItems({
      items: [],
      hitStart: true,
      hitEnd: true,
      mode: liveTimelineMode(),
    });
    const emptyUnbackfilled = roomTimelineFromItems({
      items: [],
      hitStart: false,
      hitEnd: true,
      mode: liveTimelineMode(),
    });
    const populatedUnbackfilled = roomTimelineFromItems({
      items: [eventItem("$a")],
      hitStart: false,
      hitEnd: true,
      mode: liveTimelineMode(),
    });
    expect(canReuseLiveTimelinePresentation(emptyLive, false)).toBe(true);
    expect(canReuseLiveTimelinePresentation(emptyLive, true)).toBe(false);
    expect(canReuseLiveTimelinePresentation(emptyUnbackfilled, false)).toBe(false);
    expect(canReuseLiveTimelinePresentation(populatedUnbackfilled, false)).toBe(true);
    expect(canReuseLiveTimelinePresentation({
      ...emptyLive,
      lifecycle: "warm-refreshing",
    }, false)).toBe(false);
    expect(canReuseLiveTimelinePresentation({
      ...emptyLive,
      mode: eventTimelineMode("$event"),
    }, false)).toBe(false);
  });

  it("detects pure item appends", () => {
    const first = eventItem("$first");
    const second = eventItem("$second");
    const replacement = eventItem("$replacement");

    expect(detectPureItemAppend([first], [first, second])).toBe(1);
    expect(detectPureItemAppend([first], [replacement, second])).toBeNull();
    expect(detectPureItemAppend([first, second], [first])).toBeNull();
  });

  it("updates window metadata while advancing the sequence", () => {
    const window = buildTimelineWindow([eventItem("$a")], false, true);
    const next = syncTimelineWindowMeta(window, { loadingBefore: true, hitEnd: false });

    expect(next.loadingBefore).toBe(true);
    expect(next.hitEnd).toBe(false);
    expect(next.sequence).toBe(window.sequence + 1);
  });

  it("derives boundary flags from loaded items and window caches", () => {
    const items = [eventItem("$a"), eventItem("$b"), eventItem("$c")];
    const window = createTimelineWindowState({ items: [items[1]!], hitStart: true, hitEnd: true });

    expect(timelineBoundaryFlagsFromWindow(window, items)).toEqual({
      hitStart: false,
      hitEnd: false,
    });

    expect(timelineBoundaryFlagsFromWindow(buildTimelineWindow(items, true, true), items))
      .toEqual({ hitStart: true, hitEnd: true });
  });

  it("serves loaded items around the active window", () => {
    const items = [eventItem("$a"), eventItem("$b"), eventItem("$c"), eventItem("$d")];
    const timeline = {
      ...roomTimelineFromItems({
        items,
        hitStart: true,
        hitEnd: true,
        mode: liveTimelineMode(),
      }),
      window: createTimelineWindowState({ items: [items[1]!, items[2]!], hitStart: false, hitEnd: false }),
    };

    expect(serveBeforeFromLoadedTimelineItems(timeline, 1)?.servedItems).toEqual([items[0]]);
    expect(serveAfterFromLoadedTimelineItems(timeline, 1)?.servedItems).toEqual([items[3]]);
  });

  it("matches timelines by any stable event identifier", () => {
    const item = eventItem("$remote");
    const timeline = roomTimelineFromItems({
      items: [item],
      hitStart: true,
      hitEnd: true,
      mode: liveTimelineMode(),
    });

    expect(timelineContainsEventId(timeline, "$remote")).toBe(true);
    expect(timelineContainsEventId(timeline, "missing")).toBe(false);
    expect(timelineContainsEventId(undefined, "$remote")).toBe(false);
  });
});
