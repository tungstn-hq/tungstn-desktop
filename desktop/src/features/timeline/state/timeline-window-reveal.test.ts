import { describe, expect, it } from "vitest";
import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { timelineItemId } from "@/features/timeline/model/timeline-normalize";
import { createSkeletonRange } from "../components/messages/skeleton-range";
import { createTimelineWindowState } from "./timeline-window-model";
import { revealTimelineWindowItem } from "./timeline-window-reveal";

function item(id: string): TimelineItemData {
  const event: TimelineEventData = {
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
  return { type: "Event", event };
}

function items(count: number): TimelineItemData[] {
  return Array.from({ length: count }, (_, index) => item(`$${index + 1}`));
}

function ids(timelineItems: TimelineItemData[]): string[] {
  return timelineItems.map(timelineItemId);
}

describe("timeline window reveal", () => {
  it("recenters the active window around an already-loaded target", () => {
    const loadedItems = items(10);
    const initial = createTimelineWindowState({
      items: loadedItems.slice(7),
      hitStart: true,
      hitEnd: true,
    });

    const revealed = revealTimelineWindowItem(
      initial,
      loadedItems,
      "$6",
      { maxRows: 5, sideCacheMaxRows: 10 },
    );

    expect(revealed).not.toBeNull();
    expect(ids(revealed!.activeItems)).toEqual(["$4", "$5", "$6", "$7", "$8"]);
    expect(ids(revealed!.beforeCache)).toEqual(["$1", "$2", "$3"]);
    expect(ids(revealed!.afterCache)).toEqual(["$9", "$10"]);
    expect(revealed!.hitStart).toBe(true);
    expect(revealed!.hitEnd).toBe(true);
  });

  it("leaves active targets untouched and reports missing loaded targets", () => {
    const loadedItems = items(5);
    const initial = createTimelineWindowState({ items: loadedItems.slice(2) });

    expect(revealTimelineWindowItem(initial, loadedItems, "$4")).toBe(initial);
    expect(revealTimelineWindowItem(initial, loadedItems, "$missing")).toBeNull();
  });

  it("refuses to replace a window while pagination, mutation, or skeleton work is active", () => {
    const loadedItems = items(5);
    const initial = createTimelineWindowState({ items: loadedItems.slice(2) });
    const skeleton = createSkeletonRange({
      id: "busy",
      direction: "before",
      reason: "fast-wheel",
    });
    const busyWindows = [
      { ...initial, loadingBefore: true },
      { ...initial, loadingAfter: true },
      { ...initial, queuedBefore: true },
      { ...initial, queuedAfter: true },
      { ...initial, mutationMode: "scrolling" as const },
      { ...initial, skeletonRanges: new Map([[skeleton.id, skeleton]]) },
    ];

    for (const window of busyWindows) {
      expect(revealTimelineWindowItem(window, loadedItems, "$2")).toBeNull();
    }
  });
});
