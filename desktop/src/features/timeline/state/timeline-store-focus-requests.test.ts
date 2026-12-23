import { beforeEach, describe, expect, it } from "vitest";
import type { TimelineEventData } from "@/core/types";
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
import { cancelTimelinePlacement } from "./timeline-store-access";
import { timelineRoomKey, useTimelineStore } from "./timeline-store";
import { createTimelineWindowState } from "./timeline-window-controller";

beforeEach(setupTimelineStoreTest);

describe("timeline focus requests", () => {
  it("keeps event focus requests scoped by room and nonce", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");

    useTimelineStore.getState().requestEventFocus("client-1", "!room:example.com", "$target");

    const first = useTimelineStore.getState().focusRequests[key];
    expect(first).toEqual({ eventId: "$target", nonce: 1 });

    useTimelineStore
      .getState()
      .clearEventFocusRequest("client-1", "!room:example.com", first!.nonce + 1);
    expect(useTimelineStore.getState().focusRequests[key]).toEqual(first);

    useTimelineStore
      .getState()
      .clearEventFocusRequest("client-1", "!room:example.com", first!.nonce);
    expect(useTimelineStore.getState().focusRequests[key]).toBeUndefined();
  });

  it("clears room-scoped focus requests with room state", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    useTimelineStore.getState().requestEventFocus("client-1", "!room:example.com", "$target");

    useTimelineStore.getState().clearRoom("client-1", "!room:example.com");

    expect(useTimelineStore.getState().focusRequests[key]).toBeUndefined();
  });

  it("flushes queued prepend chunks before programmatic focus", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const current = textEvent("$current", "Synced", "current");
    const older = Array.from({ length: 250 }, (_, index) =>
      textEvent(`$older-${index}`, "Synced", `older ${index}`),
    );
    useTimelineStore.setState({
      timelines: {
        [key]: {
          ...timelineFromEvents([current]),
        },
      },
    });

    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [{
      op: "Reset",
      values: [...older, current].map((event) => ({ type: "Event" as const, event })),
    }]);

    const partiallyApplied = useTimelineStore.getState().timelines[key]?.events;
    expect(partiallyApplied?.length).toBeGreaterThan(1);
    expect(partiallyApplied?.length).toBeLessThan(251);
    expect(partiallyApplied?.at(-1)?.event_or_transaction_id).toBe("$current");

    expect(useTimelineStore.getState().flushRoomPrependQueue("client-1", "!room:example.com")).toBe(true);
    expect(useTimelineStore.getState().timelines[key]?.events).toHaveLength(251);
    expect(useTimelineStore.getState().timelines[key]?.events[0]?.event_or_transaction_id).toBe("$older-0");
    expect(useTimelineStore.getState().timelines[key]?.window.activeItems).toHaveLength(220);
    expect(useTimelineStore.getState().timelines[key]?.window.afterCache).toHaveLength(31);
    expect(useTimelineStore.getState().flushRoomPrependQueue("client-1", "!room:example.com")).toBe(false);
  });

  it("reveals an already-loaded event outside the active window", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const loadedItems = timelineItemsFromIds(
      Array.from({ length: 10 }, (_, index) => `$event-${index + 1}`),
    );
    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items: loadedItems,
          window: createTimelineWindowState({
            items: loadedItems.slice(7),
            hitStart: true,
            hitEnd: true,
          }),
        }),
      },
    });

    expect(
      useTimelineStore.getState().revealLoadedEvent(
        "client-1",
        "!room:example.com",
        "$event-3",
      ),
    ).toBe(true);
    expect(itemIds(useTimelineStore.getState().timelines[key]?.window.activeItems))
      .toContain("$event-3");
    expect(
      useTimelineStore.getState().revealLoadedEvent(
        "client-1",
        "!room:example.com",
        "$missing",
      ),
    ).toBe(false);
  });

  it("restores a durable loaded-end boundary after unpagination and reveal", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const loadedItems = timelineItemsFromIds(
      Array.from({ length: 100 }, (_, index) => `$event-${index + 1}`),
    );
    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items: loadedItems,
          window: createTimelineWindowState({
            items: loadedItems,
            hitStart: true,
            hitEnd: true,
          }),
          hitStart: true,
          hitEnd: true,
        }),
      },
    });

    useTimelineStore.getState().unpaginateAroundScrollToken(
      "client-1",
      "!room:example.com",
      false,
      "$event-91",
    );

    let timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.window.hitEnd).toBe(true);
    expect(timeline?.hitEnd).toBe(false);
    expect(itemIds(timeline?.window.afterCache)).toEqual(
      Array.from({ length: 10 }, (_, index) => `$event-${index + 91}`),
    );

    expect(
      useTimelineStore.getState().revealLoadedEvent(
        "client-1",
        "!room:example.com",
        "$event-100",
      ),
    ).toBe(true);

    timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.window.hitEnd).toBe(true);
    expect(timeline?.hitEnd).toBe(true);
    expect(itemIds(timeline?.window.activeItems)).toContain("$event-100");
  });

  it("does not reveal while timeline loading or DOM mutation work is active", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const loadedItems = timelineItemsFromIds(["$event-1", "$event-2", "$event-3"]);
    const timeline = timelineWithWindow({
      items: loadedItems,
      window: createTimelineWindowState({ items: loadedItems.slice(1) }),
    });
    useTimelineStore.setState({
      timelines: { [key]: { ...timeline, lifecycle: "cold-opening" } },
    });

    expect(
      useTimelineStore.getState().revealLoadedEvent(
        "client-1",
        "!room:example.com",
        "$event-1",
      ),
    ).toBe(false);

    useTimelineStore.setState({ timelines: { [key]: timeline } });
    useTimelineStore.getState().setRoomDomMutationPaused(
      "client-1",
      "!room:example.com",
      true,
    );
    expect(
      useTimelineStore.getState().revealLoadedEvent(
        "client-1",
        "!room:example.com",
        "$event-1",
      ),
    ).toBe(false);
    useTimelineStore.getState().setRoomDomMutationPaused(
      "client-1",
      "!room:example.com",
      false,
    );
  });

  it("prevents an older focused open from replacing a newer locally revealed focus", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const staleOpen = deferred<{
      subscriptionId: string;
      initialItems: { type: "Event"; event: TimelineEventData }[];
      initialEvents: TimelineEventData[];
    }>();
    bridgeMocks.openRoomTimelineAroundEvent.mockReturnValueOnce(staleOpen.promise);
    const staleOpenPromise = useTimelineStore.getState().openTimelineAroundEvent(
      "client-1",
      "!room:example.com",
      "$stale",
    );

    const loadedItems = timelineItemsFromIds(
      Array.from({ length: 10 }, (_, index) => `$new-${index + 1}`),
    );
    useTimelineStore.setState({
      timelines: {
        [key]: timelineWithWindow({
          items: loadedItems,
          window: createTimelineWindowState({ items: loadedItems.slice(7) }),
        }),
      },
    });
    useTimelineStore.getState().requestEventFocus(
      "client-1",
      "!room:example.com",
      "$new-3",
    );
    const requestNonce = useTimelineStore.getState().focusRequests[key]?.nonce;
    expect(
      useTimelineStore.getState().revealLoadedEvent(
        "client-1",
        "!room:example.com",
        "$new-3",
      ),
    ).toBe(true);
    useTimelineStore.getState().clearEventFocusRequest(
      "client-1",
      "!room:example.com",
      requestNonce,
    );

    staleOpen.resolve({
      subscriptionId: "sub-stale",
      initialItems: [{ type: "Event", event: textEvent("$stale", "Synced") }],
      initialEvents: [],
    });
    await staleOpenPromise;

    const current = useTimelineStore.getState().timelines[key];
    expect(itemIds(current?.items)).toEqual(itemIds(loadedItems));
    expect(itemIds(current?.window.activeItems)).toContain("$new-3");
    expect(useTimelineStore.getState().focusRequests[key]).toBeUndefined();
    expect(bridgeMocks.unsubscribe).toHaveBeenCalledWith("sub-stale");
  });

  it("cancels pending placement when history leaves the same room before the old SDK snapshot arrives", async () => {
    const client = "client-1", room = "!room:example.com";
    const key = timelineRoomKey(client, room);
    const existing = textEvent("$origin", "Synced");
    useTimelineStore.setState({ timelines: { [key]: timelineFromEvents([existing]) } });
    const stale = deferred<{ subscriptionId: string; initialItems: []; initialEvents: [] }>();
    bridgeMocks.openRoomTimelineAroundEvent.mockReturnValueOnce(stale.promise);
    useTimelineStore.getState().requestEventFocus(client, room, "$target", undefined, undefined, true);
    const opening = useTimelineStore.getState().openTimelineAroundEvent(client, room, "$target");
    cancelTimelinePlacement(client, room);
    expect(useTimelineStore.getState().timelines[key]?.lifecycle).toBe("ready");
    stale.resolve({ subscriptionId: "stale", initialItems: [], initialEvents: [] });
    await expect(opening).resolves.toBe("cancelled");
    expect(itemIds(useTimelineStore.getState().timelines[key]?.items)).toEqual(["$origin"]);
    expect(useTimelineStore.getState().focusRequests[key]).toBeUndefined();
    expect(bridgeMocks.unsubscribe).toHaveBeenCalledWith("stale");
  });

  it("queues timeline diffs while DOM mutation is paused", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const current = textEvent("$current", "Synced", "current");
    const next = textEvent("$next", "Synced", "next");
    useTimelineStore.setState({
      timelines: {
        [key]: {
          ...timelineFromEvents([current]),
        },
      },
    });

    useTimelineStore.getState().setRoomDomMutationPaused("client-1", "!room:example.com", true);
    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [{
      op: "PushBack",
      value: { type: "Event", event: next },
    }]);

    expect(useTimelineStore.getState().timelines[key]?.events.map((event) => event.event_or_transaction_id))
      .toEqual(["$current"]);

    useTimelineStore.getState().setRoomDomMutationPaused("client-1", "!room:example.com", false);

    expect(useTimelineStore.getState().timelines[key]?.events.map((event) => event.event_or_transaction_id))
      .toEqual(["$current", "$next"]);
  });
});
