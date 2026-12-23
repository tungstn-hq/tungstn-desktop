import { describe, expect, it } from "vitest";
import type { TimelineDiff, TimelineEventData, TimelineItemData } from "@/core/types";
import {
  activeWindowStartsAtTimelineFront,
  diffStructuralCounts,
  durableWindowPreservation,
  isFrontPaginationRewrite,
  olderItemsBeforeActiveWindow,
  type TimelineWindowPreservationSource,
} from "./timeline-window-preservation";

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

function source(params: {
  items: TimelineItemData[];
  activeItems?: TimelineItemData[];
  beforeCache?: TimelineItemData[];
  afterCache?: TimelineItemData[];
  loadingBefore?: boolean;
}): TimelineWindowPreservationSource {
  return {
    items: params.items,
    window: {
      activeItems: params.activeItems ?? params.items,
      beforeCache: params.beforeCache ?? [],
      afterCache: params.afterCache ?? [],
      loadingBefore: params.loadingBefore ?? false,
    },
  };
}

describe("timeline window preservation", () => {
  it("counts structural timeline diff changes", () => {
    const diffs: TimelineDiff[] = [
      { op: "Append", values: [eventItem("$a"), eventItem("$b")] },
      { op: "Remove", index: 1 },
      { op: "Truncate", length: 2 },
    ];

    expect(diffStructuralCounts(diffs, 3)).toEqual({
      inserted: 2,
      removed: 3,
      authoritativeReplace: false,
    });
    expect(diffStructuralCounts([{ op: "Reset", values: [eventItem("$a")] }], 3))
      .toEqual({ inserted: 1, removed: 3, authoritativeReplace: true });
  });

  it("recognizes front pagination rewrites", () => {
    expect(isFrontPaginationRewrite([
      { op: "PushFront", value: eventItem("$older-2") },
      { op: "PushFront", value: eventItem("$older-1") },
      { op: "PopFront" },
    ], 2)).toBe(true);

    expect(isFrontPaginationRewrite([
      { op: "PushFront", value: eventItem("$older") },
      { op: "Append", values: [eventItem("$newer")] },
    ], 1)).toBe(false);
  });

  it("finds genuinely older items before the retained active window", () => {
    const active = [eventItem("$a"), eventItem("$b")];
    const older = [eventItem("$older-1"), eventItem("$older-2")];

    expect(olderItemsBeforeActiveWindow(
      source({ items: active, activeItems: active }),
      [...older, ...active],
    )).toEqual(older);

    expect(olderItemsBeforeActiveWindow(
      source({ items: active, activeItems: active }),
      active,
    )).toEqual([]);
  });

  it("detects active windows anchored at the loaded timeline front", () => {
    const items = [eventItem("$a"), eventItem("$b")];

    expect(activeWindowStartsAtTimelineFront(source({ items, activeItems: items }))).toBe(true);
    expect(activeWindowStartsAtTimelineFront(source({
      items,
      activeItems: [items[1]!],
    }))).toBe(false);
  });

  it("preserves or refreshes the active window based on diff shape", () => {
    const active = [eventItem("$a"), eventItem("$b")];
    const older = [eventItem("$older-1"), eventItem("$older-2")];

    expect(durableWindowPreservation(
      source({ items: active, activeItems: active }),
      active,
      [{ op: "Set", index: 0, value: eventItem("$a") }],
      { minimumFrontInsertedItems: 2 },
    )).toBe("refresh");

    expect(durableWindowPreservation(
      source({ items: active, activeItems: active, loadingBefore: true }),
      [...older, ...active],
      [
        { op: "PushFront", value: older[1]! },
        { op: "PushFront", value: older[0]! },
        { op: "PopFront" },
      ],
      { minimumFrontInsertedItems: 2 },
    )).toBe("front-prepend");

    expect(durableWindowPreservation(
      source({ items: active, activeItems: active }),
      [eventItem("$replacement")],
      [{ op: "Reset", values: [eventItem("$replacement")] }],
      { minimumFrontInsertedItems: 2 },
    )).toBe("none");
  });

  it("refreshes scrolled-up windows instead of rebuilding them on overlapping structural diffs", () => {
    const active = Array.from({ length: 12 }, (_, index) => eventItem(`$${index + 1}`));
    const afterCache = Array.from({ length: 40 }, (_, index) => eventItem(`$${index + 13}`));
    const items = [...active, ...afterCache];

    // Small removal (e.g. DateDivider removed) while scrolled up must refresh, not dump afterCache.
    expect(durableWindowPreservation(
      source({ items, activeItems: active, afterCache }),
      [...active.slice(0, 4), ...active.slice(5), ...afterCache],
      [{ op: "Remove", index: 4 }],
      { minimumFrontInsertedItems: 20 },
    )).toBe("refresh");

    // Multi-item E2EE decryption / Remove+Insert diff across active + afterCache must refresh.
    const decryptionDiffs: TimelineDiff[] = [
      ...Array.from({ length: 25 }, () => ({ op: "Remove" as const, index: 5 })),
      ...items.slice(5, 30).map((value, offset) => ({ op: "Insert" as const, index: 5 + offset, value })),
    ];
    expect(durableWindowPreservation(
      source({ items, activeItems: active, afterCache }),
      items,
      decryptionDiffs,
      { minimumFrontInsertedItems: 20 },
    )).toBe("refresh");

    // Pure live appends stay on the fast pure-append path ("none" -> appendLiveTimelineItems).
    const liveAppend = eventItem("$live-new");
    expect(durableWindowPreservation(
      source({ items, activeItems: active, afterCache }),
      [...items, liveAppend],
      [{ op: "PushBack", value: liveAppend }],
      { minimumFrontInsertedItems: 20 },
    )).toBe("none");
  });
});
