import { beforeEach, describe, expect, it } from "vitest";
import { createTimelineWindowState } from "./timeline-window-controller";
import {
  dateDivider,
  itemIds,
  setupTimelineStoreTest,
  textEvent,
  timelineFromEvents,
  timelineItemsFromIds,
  timelineWithWindow,
} from "./timeline-store-test-harness";
import { timelineRoomKey, useTimelineStore } from "./timeline-store";

beforeEach(setupTimelineStoreTest);

describe("timeline window rewrites", () => {
  it("keeps the visible active window when the SDK emits a large offscreen replacement", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const currentItems = timelineItemsFromIds(
      Array.from({ length: 80 }, (_, index) => `$${index + 1}`),
    );
    const active = currentItems.slice(0, 20);
    const afterCache = currentItems.slice(20);
    const window = {
      ...createTimelineWindowState({ items: active, hitStart: false, hitEnd: false }),
      afterCache,
    };

    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items: currentItems,
          window,
          hitStart: false,
          hitEnd: false,
        }),
      },
    });

    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [
      ...Array.from({ length: 40 }, () => ({ op: "Remove" as const, index: 0 })),
      {
        op: "Append" as const,
        values: timelineItemsFromIds(Array.from({ length: 40 }, (_, index) => `$${index + 81}`)),
      },
    ]);

    const timeline = useTimelineStore.getState().timelines[key];
    expect(itemIds(timeline?.items).slice(0, 3)).toEqual(["$41", "$42", "$43"]);
    expect(itemIds(timeline?.items).slice(-3)).toEqual(["$118", "$119", "$120"]);
    expect(itemIds(timeline?.window.activeItems)).toEqual(itemIds(active));
    expect(itemIds(timeline?.window.afterCache).slice(0, 3)).toEqual(["$21", "$22", "$23"]);
  });

  it("keeps the active window when the SDK rewrites the front during pagination", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const currentItems = timelineItemsFromIds(
      Array.from({ length: 80 }, (_, index) => `$${index + 1}`),
    );
    const active = currentItems.slice(40, 60);
    const window = createTimelineWindowState({ items: active, hitStart: false, hitEnd: false });

    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items: currentItems,
          window,
          hitStart: false,
          hitEnd: false,
        }),
      },
    });

    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [
      { op: "Remove", index: 0 },
      ...timelineItemsFromIds(Array.from({ length: 40 }, (_, index) => `$older-${index + 1}`))
        .map((value, index) => ({ op: "Insert" as const, index, value })),
    ]);

    const timeline = useTimelineStore.getState().timelines[key];
    expect(itemIds(timeline?.items).slice(0, 3)).toEqual(["$older-1", "$older-2", "$older-3"]);
    expect(itemIds(timeline?.items)).not.toContain("$1");
    expect(itemIds(timeline?.window.activeItems)).toEqual(itemIds(active));
  });

  it("prepends front rewrite rows into a front-anchored active window", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const currentItems = timelineItemsFromIds(
      Array.from({ length: 80 }, (_, index) => `$${index + 1}`),
    );
    const active = currentItems.slice(0, 20);
    const window = createTimelineWindowState({ items: active, hitStart: false, hitEnd: false });

    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items: currentItems,
          window,
          hitStart: false,
          hitEnd: false,
        }),
      },
    });

    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [
      { op: "Remove", index: 0 },
      ...timelineItemsFromIds(Array.from({ length: 20 }, (_, index) => `$older-${index + 1}`))
        .map((value, index) => ({ op: "Insert" as const, index, value })),
    ]);

    const timeline = useTimelineStore.getState().timelines[key];
    expect(itemIds(timeline?.items)).not.toContain("$1");
    expect(itemIds(timeline?.window.activeItems).slice(0, 3)).toEqual(["$older-1", "$older-2", "$older-3"]);
    expect(itemIds(timeline?.window.activeItems)).not.toContain("$1");
    expect(itemIds(timeline?.window.activeItems)).toContain("$2");
  });

  it("uses the first retained event when front pagination keeps a divider at the front", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const divider = dateDivider("date:front");
    const events = timelineItemsFromIds(
      Array.from({ length: 250 }, (_, index) => `$${index + 1}`),
    );
    const currentItems = [divider, ...events];
    const active = currentItems.slice(0, 31);
    const window = createTimelineWindowState({ items: active, hitStart: false, hitEnd: false });

    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items: currentItems,
          window,
          hitStart: false,
          hitEnd: false,
        }),
      },
    });

    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [
      ...timelineItemsFromIds(Array.from({ length: 20 }, (_, index) => `$older-${index + 1}`))
        .map((value, index) => ({ op: "Insert" as const, index: index + 1, value })),
    ]);

    const timeline = useTimelineStore.getState().timelines[key];
    expect(itemIds(timeline?.window.activeItems).slice(0, 5)).toEqual([
      "date:front",
      "$older-1",
      "$older-2",
      "$older-3",
      "$older-4",
    ]);
    expect(itemIds(timeline?.window.activeItems)).toContain("$1");
  });

  it("treats batched front rewrites as pagination instead of rebuilding the window", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const currentItems = timelineItemsFromIds(
      Array.from({ length: 80 }, (_, index) => `$${index + 1}`),
    );
    const active = currentItems.slice(30, 50);
    const window = createTimelineWindowState({ items: active, hitStart: false, hitEnd: false });
    const firstOlderBatch = timelineItemsFromIds(Array.from({ length: 40 }, (_, index) => `$older-a-${index}`));
    const secondOlderBatch = timelineItemsFromIds(Array.from({ length: 40 }, (_, index) => `$older-b-${index}`));

    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items: currentItems,
          window,
          hitStart: false,
          hitEnd: false,
        }),
      },
    });

    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [
      { op: "Remove", index: 0 },
      ...firstOlderBatch.map((value, index) => ({ op: "Insert" as const, index, value })),
      { op: "Remove", index: 0 },
      ...secondOlderBatch.map((value, index) => ({ op: "Insert" as const, index, value })),
    ]);

    const timeline = useTimelineStore.getState().timelines[key];
    expect(itemIds(timeline?.window.activeItems)).toEqual(itemIds(active));
    expect(itemIds(timeline?.items).slice(0, 3)).toEqual(["$older-b-0", "$older-b-1", "$older-b-2"]);
  });

  it("updates visible active-window items without rebuilding the scrollback window", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const first = textEvent("$1", "Synced", "one");
    const second = textEvent("$2", "Synced", "two");
    const third = textEvent("$3", "Synced", "three");
    useTimelineStore.setState({
      timelines: {
        [key]: timelineFromEvents([first, second, third]),
      },
    });

    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [{
      op: "Set",
      index: 1,
      value: { type: "Event", event: textEvent("$2", "Synced", "two edited") },
    }]);

    const timeline = useTimelineStore.getState().timelines[key];
    expect(itemIds(timeline?.window.activeItems)).toEqual(["$1", "$2", "$3"]);
    expect(timeline?.window.activeEvents[1]?.content).toMatchObject({
      type: "Text",
      body: "two edited",
    });
  });

  it("keeps afterCache intact on scrolled-up removals and decryption diffs when total items <= 220", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const active = [
      ...timelineItemsFromIds(Array.from({ length: 30 }, (_, index) => `$${index + 1}`)),
      dateDivider("date:mid"),
      ...timelineItemsFromIds(Array.from({ length: 20 }, (_, index) => `$${index + 31}`)),
    ];
    const afterCache = timelineItemsFromIds(
      Array.from({ length: 90 }, (_, index) => `$${index + 51}`),
    );
    const currentItems = [...active, ...afterCache];
    const window = {
      ...createTimelineWindowState({ items: active, hitStart: false, hitEnd: false }),
      afterCache,
    };

    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items: currentItems,
          window,
          hitStart: false,
          hitEnd: false,
        }),
      },
    });

    // Remove the middle DateDivider and update an active item in the same batch.
    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [
      { op: "Remove", index: 30 },
      { op: "Set", index: 10, value: { type: "Event", event: textEvent("$11", "Synced", "decrypted") } },
    ]);

    const timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.window.activeItems).toHaveLength(50);
    expect(itemIds(timeline?.window.activeItems)[0]).toBe("$1");
    expect(itemIds(timeline?.window.activeItems).at(-1)).toBe("$50");
    expect(itemIds(timeline?.window.activeItems)).not.toContain("date:mid");
    expect(timeline?.window.activeEvents[10]?.content).toMatchObject({
      type: "Text",
      body: "decrypted",
    });
    expect(timeline?.window.afterCache).toHaveLength(90);
    expect(itemIds(timeline?.window.afterCache)[0]).toBe("$51");
  });

  it("does not evict scrolled-up history or teleport forward when total items > 220", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const currentItems = timelineItemsFromIds(
      Array.from({ length: 260 }, (_, index) => `$${index + 1}`),
    );
    const active = currentItems.slice(0, 100);
    const afterCache = currentItems.slice(100);
    const window = {
      ...createTimelineWindowState({ items: active, hitStart: false, hitEnd: false }),
      afterCache,
    };

    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items: currentItems,
          window,
          hitStart: false,
          hitEnd: false,
        }),
      },
    });

    // Simulate projection diff replacing a span across activeItems + afterCache (e.g. 2 decryptions)
    // plus removing 2 items.
    const replacedSpan = [
      { type: "Event" as const, event: textEvent("$20", "Synced", "decrypted active") },
      ...currentItems.slice(20, 109),
      { type: "Event" as const, event: textEvent("$111", "Synced", "decrypted after") },
    ];
    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [
      ...Array.from({ length: 92 }, () => ({ op: "Remove" as const, index: 19 })),
      ...replacedSpan.map((value, offset) => ({ op: "Insert" as const, index: 19 + offset, value })),
    ]);

    const timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.items).toHaveLength(259);
    expect(itemIds(timeline?.window.activeItems)[0]).toBe("$1");
    expect(itemIds(timeline?.window.activeItems).at(-1)).toBe("$100");
    expect(timeline?.window.activeItems).toHaveLength(100);
    expect(timeline?.window.activeEvents[19]?.content).toMatchObject({
      type: "Text",
      body: "decrypted active",
    });
    expect(timeline?.window.afterCache).toHaveLength(159);
    expect(itemIds(timeline?.window.afterCache)[0]).toBe("$101");
    expect(itemIds(timeline?.window.afterCache).at(-1)).toBe("$260");
  });

  it("incorporates in-span insertions while scrolled up without dumping afterCache", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const active = timelineItemsFromIds(["$1", "$2", "$3", "$4"]);
    const afterCache = timelineItemsFromIds(["$5", "$6", "$7", "$8"]);
    const window = {
      ...createTimelineWindowState({ items: active, hitStart: false, hitEnd: false }),
      afterCache,
    };

    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items: [...active, ...afterCache],
          window,
          hitStart: false,
          hitEnd: false,
        }),
      },
    });

    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [
      { op: "Insert", index: 2, value: dateDivider("date:inserted") },
    ]);

    const timeline = useTimelineStore.getState().timelines[key];
    expect(itemIds(timeline?.window.activeItems)).toEqual([
      "$1",
      "$2",
      "date:inserted",
      "$3",
      "$4",
    ]);
    expect(itemIds(timeline?.window.afterCache)).toEqual(["$5", "$6", "$7", "$8"]);
  });

  it("does not dump older loaded items on an interior insertion when beforeCache was drained", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const items = timelineItemsFromIds(Array.from({ length: 14 }, (_, index) => `$${index + 1}`));
    const active = items.slice(5, 10);
    const afterCache = items.slice(10);
    const window = {
      ...createTimelineWindowState({ items: active, hitStart: false, hitEnd: false }),
      beforeCache: [],
      afterCache,
    };

    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items,
          window,
          hitStart: false,
          hitEnd: false,
        }),
      },
    });

    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [
      { op: "Insert", index: 7, value: dateDivider("date:mid") },
    ]);

    const timeline = useTimelineStore.getState().timelines[key];
    expect(itemIds(timeline?.window.activeItems)).toEqual([
      "$6",
      "$7",
      "date:mid",
      "$8",
      "$9",
      "$10",
    ]);
    expect(itemIds(timeline?.window.afterCache)).toEqual(["$11", "$12", "$13", "$14"]);
  });

  it("updates active edits and appends live-edge items without dumping beforeCache", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const beforeCache = timelineItemsFromIds(["$1", "$2", "$3", "$4"]);
    const active = timelineItemsFromIds(["$5", "$6", "$7", "$8"]);
    const window = {
      ...createTimelineWindowState({ items: active, hitStart: false, hitEnd: true }),
      beforeCache,
    };

    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items: [...beforeCache, ...active],
          window,
          hitStart: false,
          hitEnd: true,
        }),
      },
    });

    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [
      { op: "Remove", index: 5 },
      { op: "PushBack", value: { type: "Event", event: textEvent("$9", "Synced", "newest") } },
    ]);

    const timeline = useTimelineStore.getState().timelines[key];
    expect(itemIds(timeline?.window.beforeCache)).toEqual(["$1", "$2", "$3", "$4"]);
    expect(itemIds(timeline?.window.activeItems)).toEqual(["$5", "$7", "$8", "$9"]);
    expect(timeline?.hitEnd).toBe(true);
  });
});
