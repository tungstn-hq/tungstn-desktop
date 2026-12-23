import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  bridgeMocks,
  itemIds,
  setupTimelineStoreTest,
  textEvent,
  timelineFromEvents,
  timelineItemsFromIds,
  timelineWithWindow,
} from "./timeline-store-test-harness";
import { timelineRoomKey, useTimelineStore } from "./timeline-store";
import { createTimelineWindowState } from "./timeline-window-controller";
import { TIMELINE_WINDOW } from "./timeline-window-model";

beforeEach(setupTimelineStoreTest);

describe("timeline progressive prepends", () => {
  it("reveals loaded history in presentation-sized commits", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const beforeCache = timelineItemsFromIds(
      Array.from({ length: 12 }, (_, index) => `$older-${index + 1}`),
    );
    const activeItems = timelineItemsFromIds(["$current-1", "$current-2"]);
    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items: [...beforeCache, ...activeItems],
          window: {
            ...createTimelineWindowState({ items: activeItems, hitEnd: true }),
            beforeCache,
          },
          hitStart: false,
          hitEnd: true,
        }),
      },
    });

    await useTimelineStore.getState().paginateBackward("client-1", "!room:example.com");

    expect(bridgeMocks.paginateBackward).not.toHaveBeenCalled();
    const timeline = useTimelineStore.getState().timelines[key];
    expect(itemIds(timeline?.window.activeItems)).toEqual([
      "$older-8",
      "$older-9",
      "$older-10",
      "$older-11",
      "$older-12",
      "$current-1",
      "$current-2",
    ]);
    expect(itemIds(timeline?.window.beforeCache)).toEqual([
      "$older-1",
      "$older-2",
      "$older-3",
      "$older-4",
      "$older-5",
      "$older-6",
      "$older-7",
    ]);
  });

  it("commits an SDK pagination page across frame-sized chunks", async () => {
    vi.useFakeTimers();
    try {
      const key = timelineRoomKey("client-1", "!room:example.com");
      const current = textEvent("$current", "Synced", "current");
      const older = Array.from({ length: 20 }, (_, index) =>
        textEvent(`$older-${index}`, "Synced", `older ${index}`),
      );
      useTimelineStore.setState({
        timelines: {
          [key]: timelineFromEvents([current]),
        },
      });

      useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [{
        op: "Reset",
        values: [...older, current].map((event) => ({ type: "Event" as const, event })),
      }]);

      expect(
        useTimelineStore.getState().timelines[key]?.events.map((event) => event.event_or_transaction_id),
      ).toEqual([
        "$older-15",
        "$older-16",
        "$older-17",
        "$older-18",
        "$older-19",
        "$current",
      ]);

      await vi.advanceTimersByTimeAsync(16);
      expect(useTimelineStore.getState().timelines[key]?.events).toHaveLength(11);

      await vi.advanceTimersByTimeAsync(32);
      expect(useTimelineStore.getState().timelines[key]?.events).toHaveLength(21);
      expect(
        useTimelineStore.getState().timelines[key]?.events.map((event) => event.event_or_transaction_id),
      ).toEqual([...older, current].map((event) => event.event_or_transaction_id));
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps sustained history prepends inside the active presentation window", async () => {
    vi.useFakeTimers();
    try {
      const key = timelineRoomKey("client-1", "!room:example.com");
      const current = Array.from({ length: TIMELINE_WINDOW.maxRows }, (_, index) =>
        textEvent(`$current-${index}`, "Synced", `current ${index}`),
      );
      const older = Array.from({ length: 20 }, (_, index) =>
        textEvent(`$older-${index}`, "Synced", `older ${index}`),
      );
      useTimelineStore.setState({
        timelines: {
          [key]: timelineFromEvents(current),
        },
      });

      useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [{
        op: "Reset",
        values: [...older, ...current].map((event) => ({ type: "Event" as const, event })),
      }]);
      await vi.advanceTimersByTimeAsync(48);

      const timeline = useTimelineStore.getState().timelines[key];
      expect(timeline?.window.activeItems).toHaveLength(TIMELINE_WINDOW.maxRows);
      expect(itemIds(timeline?.window.activeItems).slice(0, older.length)).toEqual(
        older.map((event) => event.timeline_item_id),
      );
      expect(itemIds(timeline?.window.afterCache)).toEqual(
        current.slice(-older.length).map((event) => event.timeline_item_id),
      );
      expect(timeline?.items).toHaveLength(TIMELINE_WINDOW.maxRows + older.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
