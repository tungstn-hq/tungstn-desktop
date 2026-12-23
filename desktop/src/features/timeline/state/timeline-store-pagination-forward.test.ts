import { beforeEach, describe, expect, it } from "vitest";
import { createTimelineWindowState } from "./timeline-window-controller";
import {
  bridgeMocks,
  deferred,
  itemIds,
  setupTimelineStoreTest,
  textEvent,
  timelineFromEvents,
  timelineItemsFromIds,
  timelineWithWindow,
} from "./timeline-store-test-harness";
import { timelineRoomKey, useTimelineStore } from "./timeline-store";

beforeEach(setupTimelineStoreTest);

describe("focused timeline forward pagination", () => {
  it("serves newer focused rows from after cache before bridge pagination", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const active = timelineItemsFromIds(["$1", "$2"]);
    const afterCache = timelineItemsFromIds(["$3", "$4"]);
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
          mode: { kind: "event", eventId: "$1" },
        }),
      },
    });

    await useTimelineStore.getState().paginateForward("client-1", "!room:example.com");

    expect(bridgeMocks.paginateForward).not.toHaveBeenCalled();
    const timeline = useTimelineStore.getState().timelines[key];
    expect(itemIds(timeline?.window.activeItems)).toEqual([
      "$1",
      "$2",
      "$3",
      "$4",
    ]);
    expect(timeline?.window.afterCache).toHaveLength(0);
    expect(timeline?.hitEnd).toBe(false);
    expect(timeline?.lifecycle).toBe("ready");
  });

  it("serves newer live rows from after cache before stopping at the live end", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const active = timelineItemsFromIds(["$1", "$2"]);
    const afterCache = timelineItemsFromIds(["$3", "$4"]);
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

    await useTimelineStore.getState().paginateForward("client-1", "!room:example.com");

    expect(bridgeMocks.paginateForward).not.toHaveBeenCalled();
    const timeline = useTimelineStore.getState().timelines[key];
    expect(itemIds(timeline?.window.activeItems)).toEqual([
      "$1",
      "$2",
      "$3",
      "$4",
    ]);
    expect(timeline?.window.afterCache).toHaveLength(0);
    expect(timeline?.hitEnd).toBe(true);
    expect(timeline?.window.hitEnd).toBe(true);
    expect(timeline?.lifecycle).toBe("ready");
  });

  it("keeps live forward pagination open when after cache is empty but loaded newer items remain", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const items = timelineItemsFromIds(["$1", "$2", "$3", "$4", "$5", "$6"]);
    const active = items.slice(0, 2);
    const afterCache = items.slice(2, 4);
    const window = {
      ...createTimelineWindowState({ items: active, hitStart: true, hitEnd: false }),
      afterCache,
    };

    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items,
          window,
          hitStart: true,
          hitEnd: false,
        }),
      },
    });

    await useTimelineStore.getState().paginateForward("client-1", "!room:example.com");

    expect(bridgeMocks.paginateForward).not.toHaveBeenCalled();
    const timeline = useTimelineStore.getState().timelines[key];
    expect(itemIds(timeline?.window.activeItems)).toEqual(["$1", "$2", "$3", "$4"]);
    expect(timeline?.window.afterCache).toHaveLength(0);
    expect(timeline?.hitEnd).toBe(false);
    expect(timeline?.window.hitEnd).toBe(false);
  });

  it("serves newer rows from loaded timeline items when the side cache was capped", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const items = timelineItemsFromIds(["$1", "$2", "$3", "$4"]);
    const active = items.slice(0, 2);
    const window = createTimelineWindowState({ items: active, hitStart: true, hitEnd: true });

    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items,
          window,
          hitStart: true,
          hitEnd: true,
        }),
      },
    });

    await useTimelineStore.getState().paginateForward("client-1", "!room:example.com");

    expect(bridgeMocks.paginateForward).not.toHaveBeenCalled();
    const timeline = useTimelineStore.getState().timelines[key];
    expect(itemIds(timeline?.window.activeItems)).toEqual(["$1", "$2", "$3", "$4"]);
    expect(timeline?.hitEnd).toBe(true);
  });

  it("serves loaded newer rows in multiple batches before restoring live hitEnd", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const items = timelineItemsFromIds(Array.from({ length: 25 }, (_, index) => `$${index + 1}`));
    const active = items.slice(0, 2);
    const window = createTimelineWindowState({ items: active, hitStart: true, hitEnd: true });

    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items,
          window,
          hitStart: true,
          hitEnd: true,
        }),
      },
    });

    await useTimelineStore.getState().paginateForward("client-1", "!room:example.com");

    let timeline = useTimelineStore.getState().timelines[key];
    expect(bridgeMocks.paginateForward).not.toHaveBeenCalled();
    expect(itemIds(timeline?.window.activeItems)).toEqual(
      Array.from({ length: 22 }, (_, index) => `$${index + 1}`),
    );
    expect(timeline?.hitEnd).toBe(false);

    await useTimelineStore.getState().paginateForward("client-1", "!room:example.com");

    timeline = useTimelineStore.getState().timelines[key];
    expect(bridgeMocks.paginateForward).not.toHaveBeenCalled();
    expect(itemIds(timeline?.window.activeItems)).toEqual(
      Array.from({ length: 25 }, (_, index) => `$${index + 1}`),
    );
    expect(timeline?.hitEnd).toBe(true);
  });

  it("paginates forward only for focused history windows", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    bridgeMocks.paginateForward.mockResolvedValue({
      requestId: "forward-test",
      direction: "Forward",
      hitBoundary: true,
      requestedLimit: 20,
      itemCountBefore: 2,
      itemCountAfter: 2,
      firstItemIdBefore: "$target",
      firstItemIdAfter: "$target",
      lastItemIdBefore: "$newer",
      lastItemIdAfter: "$newer",
      generation: 1,
    });
    useTimelineStore.setState({
      timelines: {
        [key]: {
          ...timelineFromEvents([
            textEvent("$target", "Synced", "target"),
            textEvent("$newer", "Synced", "newer"),
          ]),
          hitEnd: false,
          mode: { kind: "event", eventId: "$target" },
        },
      },
    });

    await useTimelineStore.getState().paginateForward("client-1", "!room:example.com");

    expect(bridgeMocks.paginateForward).toHaveBeenCalledWith(
      "client-1",
      "!room:example.com",
      expect.objectContaining({ limit: 20, reason: "Wheel" }),
    );
    expect(useTimelineStore.getState().timelines[key]?.hitEnd).toBe(true);
    expect(useTimelineStore.getState().timelines[key]?.lifecycle).toBe("ready");
  });

  it("does not paginate forward in live timelines", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    bridgeMocks.paginateForward.mockResolvedValue({
      requestId: "forward-test",
      direction: "Forward",
      hitBoundary: false,
      requestedLimit: 20,
      itemCountBefore: 1,
      itemCountAfter: 1,
      firstItemIdBefore: "$live",
      firstItemIdAfter: "$live",
      lastItemIdBefore: "$live",
      lastItemIdAfter: "$live",
      generation: 1,
    });
    useTimelineStore.setState({
      timelines: {
        [key]: {
          ...timelineFromEvents([textEvent("$live", "Synced", "live")]),
          hitEnd: false,
        },
      },
    });

    await useTimelineStore.getState().paginateForward("client-1", "!room:example.com");

    expect(bridgeMocks.paginateForward).not.toHaveBeenCalled();
    expect(useTimelineStore.getState().timelines[key]?.hitEnd).toBe(false);
  });

  it("keeps RoomTimeline.hitEnd false when focused forward hitBoundary arrives while afterCache still has items", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const request = deferred<{
      requestId: string;
      direction: "Forward";
      hitBoundary: boolean;
      requestedLimit: number;
      itemCountBefore: number;
      itemCountAfter: number;
      firstItemIdBefore: string;
      firstItemIdAfter: string;
      lastItemIdBefore: string;
      lastItemIdAfter: string;
      generation: number;
    }>();
    bridgeMocks.paginateForward.mockReturnValueOnce(request.promise);
    useTimelineStore.setState({
      timelines: {
        [key]: {
          ...timelineFromEvents([
            textEvent("$1", "Synced", "one"),
            textEvent("$2", "Synced", "two"),
          ]),
          hitEnd: false,
          mode: { kind: "event", eventId: "$1" },
        },
      },
    });

    const paginate = useTimelineStore.getState().paginateForward("client-1", "!room:example.com");

    useTimelineStore.setState((state) => {
      const current = state.timelines[key]!;
      const newer = timelineItemsFromIds(["$3", "$4"]);
      return {
        timelines: {
          ...state.timelines,
          [key]: {
            ...current,
            items: [...current.items, ...newer],
            window: {
              ...current.window,
              afterCache: newer,
            },
          },
        },
      };
    });

    request.resolve({
      requestId: "forward-after-cache",
      direction: "Forward",
      hitBoundary: true,
      requestedLimit: 20,
      itemCountBefore: 2,
      itemCountAfter: 4,
      firstItemIdBefore: "$1",
      firstItemIdAfter: "$1",
      lastItemIdBefore: "$2",
      lastItemIdAfter: "$4",
      generation: 1,
    });
    await paginate;

    const timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.window.hitEnd).toBe(true);
    expect(timeline?.hitEnd).toBe(false);
    expect(bridgeMocks.openRoomTimeline).not.toHaveBeenCalled();
  });

  it("keeps hitEnd false and avoids premature live handover on afterCache serve while diffs are queued", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const active = timelineItemsFromIds(["$1", "$2"]);
    const afterCache = timelineItemsFromIds(["$3"]);
    const window = {
      ...createTimelineWindowState({ items: active, hitStart: false, hitEnd: true }),
      afterCache,
    };
    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items: [...active, ...afterCache],
          window,
          hitStart: false,
          hitEnd: false,
          mode: { kind: "event", eventId: "$1" },
        }),
      },
    });

    useTimelineStore.getState().setRoomDomMutationPaused("client-1", "!room:example.com", true);
    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [{
      op: "PushBack",
      value: { type: "Event", event: textEvent("$4", "Synced", "four") },
    }]);

    await useTimelineStore.getState().paginateForward("client-1", "!room:example.com");

    const timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.hitEnd).toBe(false);
    expect(bridgeMocks.openRoomTimeline).not.toHaveBeenCalled();
  });

  it("restores live hitEnd after pending diffs flush when afterCache drained while paused, and avoids leaking hitStart", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const active = timelineItemsFromIds(["$1", "$2"]);
    const afterCache = timelineItemsFromIds(["$3"]);
    const window = {
      ...createTimelineWindowState({ items: active, hitStart: true, hitEnd: false }),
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

    useTimelineStore.getState().setRoomDomMutationPaused("client-1", "!room:example.com", true);
    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [{
      op: "PushBack",
      value: { type: "Event", event: textEvent("$4", "Synced", "four") },
    }]);

    await useTimelineStore.getState().paginateForward("client-1", "!room:example.com");

    let timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.window.hitEnd).toBe(true);
    expect(timeline?.hitEnd).toBe(false);
    expect(timeline?.hitStart).toBe(false);

    useTimelineStore.getState().setRoomDomMutationPaused("client-1", "!room:example.com", false);
    timeline = useTimelineStore.getState().timelines[key];
    expect(itemIds(timeline?.window.activeItems)).toEqual(["$1", "$2", "$3", "$4"]);
    expect(timeline?.hitEnd).toBe(true);
  });
});
