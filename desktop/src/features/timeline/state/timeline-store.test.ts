import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TimelineEventData } from "@/core/types";
import {
  bridgeMocks,
  deferred,
  setupTimelineStoreTest,
  textEvent,
  timelineFromEvents,
} from "./timeline-store-test-harness";
import { timelineRoomKey, useTimelineStore } from "./timeline-store";

beforeEach(setupTimelineStoreTest);
afterEach(() => {
  vi.useRealTimers();
});

describe("timeline opening", () => {
  it("opens empty ordered snapshots for live and focused rooms", async () => {
    const store = useTimelineStore.getState();
    bridgeMocks.openRoomTimeline.mockResolvedValueOnce({ subscriptionId: "empty-live", initialItems: [] });
    expect(await store.openTimeline("client-1", "!room:example.com")).toBe("opened");
    bridgeMocks.openRoomTimelineAroundEvent.mockResolvedValueOnce({ subscriptionId: "empty-focus", initialItems: [] });
    expect(await store.openTimelineAroundEvent("client-1", "!room:example.com", "$target")).toBe("opened");
  });

  it("presents a cached live timeline while its SDK subscription reopens", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const cachedEvent = textEvent("$cached", "Synced", "cached");
    const reopen = deferred<{
      subscriptionId: string;
      initialItems: { type: "Event"; event: TimelineEventData }[];
      initialEvents: TimelineEventData[];
    }>();
    useTimelineStore.setState({
      timelines: { [key]: timelineFromEvents([cachedEvent]) },
      roomOrder: [key],
    });
    bridgeMocks.openRoomTimeline.mockReturnValueOnce(reopen.promise);

    const openPromise = useTimelineStore.getState().openTimeline("client-1", "!room:example.com");

    let timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.lifecycle).toBe("warm-refreshing");
    expect(timeline?.events.map((event) => event.event_or_transaction_id)).toEqual(["$cached"]);

    reopen.resolve({ subscriptionId: "sub-warm", initialItems: [], initialEvents: [] });
    await openPromise;

    timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.lifecycle).toBe("ready");
    expect(timeline?.events.map((event) => event.event_or_transaction_id)).toEqual(["$cached"]);
  });

  it("keeps sourceItems synced to an empty warm-reopen snapshot so later diffs never duplicate older generations", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const gen1Event: TimelineEventData = {
      ...textEvent("$msg", "Synced", "hello"),
      timeline_item_id: "client-1:!room:example.com:1:10",
    };
    const gen2Event: TimelineEventData = {
      ...textEvent("$msg", "Synced", "hello"),
      timeline_item_id: "client-1:!room:example.com:2:10",
    };
    const gen2Divider = {
      type: "DateDivider" as const,
      timeline_item_id: "client-1:!room:example.com:2:1",
      timestamp: 1_700_000_000_000,
    };

    bridgeMocks.openRoomTimeline
      .mockResolvedValueOnce({
        subscriptionId: "sub-gen-1",
        generation: 1,
        initialItems: [{ type: "Event", event: gen1Event }],
        initialEvents: [],
      })
      .mockResolvedValueOnce({
        subscriptionId: "sub-gen-2",
        generation: 2,
        initialItems: [],
        initialEvents: [],
      });

    await useTimelineStore.getState().openTimeline("client-1", "!room:example.com");
    await useTimelineStore.getState().openTimeline("client-1", "!room:example.com");

    let timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.generation).toBe(2);
    expect(timeline?.sourceItems).toEqual([]);
    expect(timeline?.hitStart).toBe(false);
    expect(timeline?.events.map((event) => event.timeline_item_id)).toEqual([
      "client-1:!room:example.com:1:10",
    ]);

    // Generation 2 starts from [] in Rust, so its first diff appends relative to []
    // and later pagination inserts older messages at index 0.
    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [
      { op: "Append", values: [gen2Divider] },
    ], 2);
    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [
      { op: "Insert", index: 0, value: { type: "Event", event: gen2Event } },
    ], 2);

    timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.sourceItems?.map((item) => (
      item.type === "Event" ? item.event.timeline_item_id : item.timeline_item_id
    ))).toEqual([
      "client-1:!room:example.com:2:10",
      "client-1:!room:example.com:2:1",
    ]);
    expect(timeline?.events.map((event) => event.timeline_item_id)).toEqual([
      "client-1:!room:example.com:2:10",
    ]);
    expect(timeline?.window.activeEvents.map((event) => event.timeline_item_id)).toEqual([
      "client-1:!room:example.com:2:10",
    ]);
  });

  it("treats a resolved empty live timeline at start as a warm snapshot", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const reopen = deferred<{
      subscriptionId: string;
      initialItems: { type: "Event"; event: TimelineEventData }[];
      initialEvents: TimelineEventData[];
    }>();
    const emptyAtStart = timelineFromEvents([]);
    useTimelineStore.setState({
      timelines: {
        [key]: {
          ...emptyAtStart,
          hitStart: true,
          window: { ...emptyAtStart.window, hitStart: true },
        },
      },
      roomOrder: [key],
    });
    bridgeMocks.openRoomTimeline.mockReturnValueOnce(reopen.promise);

    const openPromise = useTimelineStore.getState().openTimeline("client-1", "!room:example.com");

    expect(useTimelineStore.getState().timelines[key]?.lifecycle).toBe("warm-refreshing");
    reopen.resolve({ subscriptionId: "sub-empty", initialItems: [], initialEvents: [] });
    await openPromise;
    expect(useTimelineStore.getState().timelines[key]?.lifecycle).toBe("ready");
    expect(useTimelineStore.getState().timelines[key]?.hitStart).toBe(true);
  });

  it("treats an empty unbackfilled live timeline as a cold open", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const reopen = deferred<{
      subscriptionId: string;
      initialItems: { type: "Event"; event: TimelineEventData }[];
      initialEvents: TimelineEventData[];
    }>();
    useTimelineStore.setState({
      timelines: { [key]: timelineFromEvents([]) },
      roomOrder: [key],
    });
    bridgeMocks.openRoomTimeline.mockReturnValueOnce(reopen.promise);

    const openPromise = useTimelineStore.getState().openTimeline("client-1", "!room:example.com");

    expect(useTimelineStore.getState().timelines[key]?.lifecycle).toBe("cold-opening");
    reopen.resolve({ subscriptionId: "sub-cold", initialItems: [], initialEvents: [] });
    await openPromise;
    expect(useTimelineStore.getState().timelines[key]?.lifecycle).toBe("ready");
  });

  it("does not present a focused snapshot while opening the live timeline", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const reopen = deferred<{
      subscriptionId: string;
      initialItems: { type: "Event"; event: TimelineEventData }[];
      initialEvents: TimelineEventData[];
    }>();
    useTimelineStore.setState({
      timelines: {
        [key]: {
          ...timelineFromEvents([textEvent("$focused", "Synced", "focused")]),
          mode: { kind: "event", eventId: "$focused" },
        },
      },
      roomOrder: [key],
    });
    bridgeMocks.openRoomTimeline.mockReturnValueOnce(reopen.promise);

    const openPromise = useTimelineStore.getState().openTimeline("client-1", "!room:example.com");

    const opening = useTimelineStore.getState().timelines[key];
    expect(opening?.lifecycle).toBe("cold-opening");
    expect(opening?.events).toEqual([]);
    reopen.resolve({ subscriptionId: "sub-live", initialItems: [], initialEvents: [] });
    await openPromise;
  });

  it("treats an explicit force refresh as a cold open", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const reopen = deferred<{
      subscriptionId: string;
      initialItems: { type: "Event"; event: TimelineEventData }[];
      initialEvents: TimelineEventData[];
    }>();
    useTimelineStore.setState({
      timelines: { [key]: timelineFromEvents([textEvent("$cached", "Synced", "cached")]) },
      roomOrder: [key],
    });
    bridgeMocks.openRoomTimeline.mockReturnValueOnce(reopen.promise);

    const openPromise = useTimelineStore.getState().openTimeline(
      "client-1",
      "!room:example.com",
      { forceRefresh: true },
    );

    const opening = useTimelineStore.getState().timelines[key];
    expect(opening?.lifecycle).toBe("cold-opening");
    expect(opening?.events).toEqual([]);
    reopen.resolve({ subscriptionId: "sub-refreshed", initialItems: [], initialEvents: [] });
    await openPromise;
  });

  it("retains cached presentation when a warm refresh fails", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const cachedEvent = textEvent("$cached", "Synced", "cached");
    const reopen = deferred<{
      subscriptionId: string;
      initialItems: { type: "Event"; event: TimelineEventData }[];
      initialEvents: TimelineEventData[];
    }>();
    useTimelineStore.setState({
      timelines: { [key]: timelineFromEvents([cachedEvent]) },
      roomOrder: [key],
    });
    bridgeMocks.openRoomTimeline.mockReturnValueOnce(reopen.promise);

    const openPromise = useTimelineStore.getState().openTimeline("client-1", "!room:example.com");
    expect(useTimelineStore.getState().timelines[key]?.lifecycle).toBe("warm-refreshing");

    reopen.reject(new Error("refresh failed"));
    await openPromise;

    const timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.lifecycle).toBe("ready");
    expect(timeline?.events.map((event) => event.event_or_transaction_id)).toEqual(["$cached"]);
  });

  it("coalesces a remount into the in-flight live open", async () => {
    const firstOpen = deferred<{
      subscriptionId: string;
      initialItems: { type: "Event"; event: TimelineEventData }[];
      initialEvents: TimelineEventData[];
    }>();
    const initialEvent = textEvent("$initial", "Synced", "initial");

    bridgeMocks.openRoomTimeline
      .mockReturnValueOnce(firstOpen.promise);

    const firstOpenPromise = useTimelineStore
      .getState()
      .openTimeline("client-1", "!room:example.com");

    expect(useTimelineStore.getState().timelines[timelineRoomKey("client-1", "!room:example.com")]?.lifecycle)
      .toBe("cold-opening");

    await useTimelineStore.getState().closeTimeline("client-1", "!room:example.com");

    const remountOpenPromise = useTimelineStore
      .getState()
      .openTimeline("client-1", "!room:example.com");

    expect(bridgeMocks.openRoomTimeline).toHaveBeenCalledTimes(1);

    firstOpen.resolve({
      subscriptionId: "sub-initial",
      initialItems: [{ type: "Event", event: initialEvent }],
      initialEvents: [],
    });
    await Promise.all([firstOpenPromise, remountOpenPromise]);

    const timeline = useTimelineStore.getState().timelines[timelineRoomKey("client-1", "!room:example.com")];
    expect(timeline?.lifecycle).toBe("ready");
    expect(timeline?.events.map((event) => event.event_or_transaction_id)).toEqual(["$initial"]);
    expect(bridgeMocks.unsubscribe).not.toHaveBeenCalledWith("sub-initial");
  });

  it("force refreshes cached open timelines during resync", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const existingEvent = textEvent("$existing", "Synced", "existing");
    const refreshedEvent = textEvent("$refreshed", "Synced", "refreshed");
    useTimelineStore.setState({
      timelines: {
        [key]: timelineFromEvents([existingEvent]),
      },
      roomOrder: [key],
    });
    bridgeMocks.openRoomTimeline.mockResolvedValue({
      subscriptionId: "sub-refreshed",
      initialItems: [],
      initialEvents: [],
    });

    await useTimelineStore.getState().resyncOpenTimelines("client-1");

    expect(bridgeMocks.openRoomTimeline).toHaveBeenCalledWith(
      "client-1",
      "!room:example.com",
      undefined,
      { forceRefresh: true },
    );
    expect(useTimelineStore.getState().timelines[key]?.events).toEqual([]);

    bridgeMocks.openRoomTimeline.mockResolvedValue({
      subscriptionId: "sub-refreshed-2",
      initialItems: [{ type: "Event", event: refreshedEvent }],
      initialEvents: [],
    });

    await useTimelineStore.getState().resyncOpenTimelines("client-1");

    expect(useTimelineStore.getState().timelines[key]?.events.map((event) => event.event_or_transaction_id))
      .toEqual(["$refreshed"]);
  });

  it("keeps the previous subscription when a remount reopen fails", async () => {
    const existingEvent = textEvent("$existing", "Synced", "existing");

    bridgeMocks.openRoomTimeline
      .mockResolvedValueOnce({
        subscriptionId: "sub-existing",
        initialItems: [{ type: "Event", event: existingEvent }],
        initialEvents: [],
      })
      .mockRejectedValueOnce(new Error("open failed"));

    await useTimelineStore
      .getState()
      .openTimeline("client-1", "!room:example.com");
    await useTimelineStore
      .getState()
      .closeTimeline("client-1", "!room:example.com");
    await useTimelineStore
      .getState()
      .openTimeline("client-1", "!room:example.com");

    const timeline = useTimelineStore.getState().timelines[timelineRoomKey("client-1", "!room:example.com")];
    expect(timeline?.lifecycle).toBe("ready");
    expect(timeline?.events.map((event) => event.event_or_transaction_id)).toEqual(["$existing"]);
    expect(bridgeMocks.unsubscribe).not.toHaveBeenCalledWith("sub-existing");
    expect(bridgeMocks.closeRoomTimeline).not.toHaveBeenCalled();
  });

  it("retains the installed window while a focused replacement prepares", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const existingEvent = textEvent("$existing", "Synced", "existing");
    const targetEvent = textEvent("$target", "Synced", "target");
    const focusedOpen = deferred<{
      subscriptionId: string;
      initialItems: { type: "Event"; event: TimelineEventData }[];
      initialEvents: TimelineEventData[];
    }>();
    useTimelineStore.setState({
      timelines: {
        [key]: timelineFromEvents([existingEvent]),
      },
      roomOrder: [key],
    });
    bridgeMocks.openRoomTimelineAroundEvent.mockReturnValueOnce(focusedOpen.promise);

    const openPromise = useTimelineStore
      .getState()
      .openTimelineAroundEvent("client-1", "!room:example.com", "$target");

    let timeline = useTimelineStore.getState().timelines[key];
    const row = timeline?.window.activeRows[0];
    expect(row?.kind).toBe("item");
    expect(timeline?.mode).toEqual({ kind: "live" });
    expect(timeline?.lifecycle).toBe("warm-refreshing");


    focusedOpen.resolve({
      subscriptionId: "sub-focused",
      initialItems: [{ type: "Event", event: targetEvent }],
      initialEvents: [],
    });
    await openPromise;

    timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.lifecycle).toBe("ready");
    expect(timeline?.window.skeletonRanges.size).toBe(0);
    expect(timeline?.events.map((event) => event.event_or_transaction_id)).toEqual(["$target"]);
  });

  it("keeps the current window until the focused replacement succeeds", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const existingEvents = Array.from({ length: 100 }, (_, index) => (
      textEvent(`$${index + 1}`, "Synced", `message ${index + 1}`)
    ));
    const focusedOpen = deferred<{
      subscriptionId: string;
      initialItems: { type: "Event"; event: TimelineEventData }[];
      initialEvents: TimelineEventData[];
    }>();
    useTimelineStore.setState({
      timelines: { [key]: timelineFromEvents(existingEvents) },
      roomOrder: [key],
    });
    bridgeMocks.openRoomTimelineAroundEvent.mockReturnValueOnce(focusedOpen.promise);

    const openPromise = useTimelineStore
      .getState()
      .openTimelineAroundEvent("client-1", "!room:example.com", "$50");

    const openingTimeline = useTimelineStore.getState().timelines[key];
    expect(openingTimeline?.window.activeItems).toHaveLength(100);
    expect(openingTimeline?.window.activeEvents.some((event) => (
      event.event_or_transaction_id === "$50"
    ))).toBe(true);
    expect(openingTimeline?.window.beforeCache).toHaveLength(0);
    expect(openingTimeline?.window.afterCache).toHaveLength(0);

    focusedOpen.resolve({
      subscriptionId: "sub-focused",
      initialItems: [{ type: "Event", event: existingEvents[49]! }],
      initialEvents: [],
    });
    await openPromise;
  });

  it("retains a failed local echo outside a focused timeline that does not render it", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const existingEvent = textEvent("$existing", "Synced", "existing");
    const failedLocalEcho = textEvent("$local:txn-1", { Error: { message: "Failed to send" } }, "failed");
    const targetEvent = textEvent("$target", "Synced", "target");

    useTimelineStore.setState({
      timelines: {
        [key]: timelineFromEvents([existingEvent]),
      },
      roomOrder: [key],
    });
    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [
      { op: "PushBack", value: { type: "Event", event: failedLocalEcho } },
    ]);
    expect(useTimelineStore.getState().pendingLocalMessages[key]?.["txn-1"]).toMatchObject({
      event_or_transaction_id: "$local:txn-1",
    });

    bridgeMocks.openRoomTimelineAroundEvent.mockResolvedValueOnce({
      subscriptionId: "sub-focused",
      initialItems: [{ type: "Event", event: targetEvent }],
      initialEvents: [],
    });

    await useTimelineStore
      .getState()
      .openTimelineAroundEvent("client-1", "!room:example.com", "$target");

    const timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.events.map((event) => event.event_or_transaction_id)).toEqual(["$target"]);
    expect(timeline?.window.activeEvents.map((event) => event.event_or_transaction_id)).toEqual(["$target"]);
    expect(useTimelineStore.getState().pendingLocalMessages[key]?.["txn-1"]).toMatchObject({
      event_or_transaction_id: "$local:txn-1",
    });
  });

  it("filters send-queue local echoes from focused snapshots while caching them", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const targetEvent = textEvent("$target", "Synced", "target");
    const failedLocalEcho = textEvent("$local:txn-1", { Error: { message: "Failed to send" } }, "failed");

    bridgeMocks.openRoomTimelineAroundEvent.mockResolvedValueOnce({
      subscriptionId: "sub-focused",
      initialItems: [
        { type: "Event", event: targetEvent },
        { type: "Event", event: failedLocalEcho },
      ],
      initialEvents: [],
    });

    await useTimelineStore
      .getState()
      .openTimelineAroundEvent("client-1", "!room:example.com", "$target");

    const timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.events.map((event) => event.event_or_transaction_id)).toEqual(["$target"]);
    expect(timeline?.window.activeEvents.map((event) => event.event_or_transaction_id)).toEqual(["$target"]);
    expect(useTimelineStore.getState().pendingLocalMessages[key]?.["txn-1"]).toMatchObject({
      event_or_transaction_id: "$local:txn-1",
    });
  });

  it("surfaces cached failed local echoes again when returning to the live timeline", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const existingEvent = textEvent("$existing", "Synced", "existing");
    const failedLocalEcho = textEvent("$local:txn-1", { Error: { message: "Failed to send" } }, "failed");
    const targetEvent = textEvent("$target", "Synced", "target");
    const liveEvent = textEvent("$live", "Synced", "live");

    useTimelineStore.setState({
      timelines: {
        [key]: timelineFromEvents([existingEvent]),
      },
      roomOrder: [key],
    });
    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [
      { op: "PushBack", value: { type: "Event", event: failedLocalEcho } },
    ]);
    bridgeMocks.openRoomTimelineAroundEvent.mockResolvedValueOnce({
      subscriptionId: "sub-focused",
      initialItems: [{ type: "Event", event: targetEvent }],
      initialEvents: [],
    });
    await useTimelineStore
      .getState()
      .openTimelineAroundEvent("client-1", "!room:example.com", "$target");

    bridgeMocks.openRoomTimeline.mockResolvedValueOnce({
      subscriptionId: "sub-live",
      initialItems: [{ type: "Event", event: liveEvent }],
      initialEvents: [],
    });

    await useTimelineStore.getState().openTimeline("client-1", "!room:example.com");

    const timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.mode.kind).toBe("live");
    expect(timeline?.events.map((event) => event.event_or_transaction_id)).toEqual([
      "$live",
      "$local:txn-1",
    ]);
    expect(timeline?.window.activeEvents.map((event) => event.event_or_transaction_id)).toEqual([
      "$live",
      "$local:txn-1",
    ]);
  });

  it("rehydrates persisted unsent local echoes from a live timeline open", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const remoteEvent = textEvent("$live", "Synced", "live");
    const failedLocalEcho = textEvent("$local:txn-1", { Error: { message: "Failed to send" } }, "failed");

    bridgeMocks.openRoomTimeline.mockResolvedValueOnce({
      subscriptionId: "sub-live",
      initialItems: [
        { type: "Event", event: remoteEvent },
        { type: "Event", event: failedLocalEcho },
      ],
      initialEvents: [],
    });

    await useTimelineStore.getState().openTimeline("client-1", "!room:example.com");

    const timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.events.map((event) => event.event_or_transaction_id)).toEqual([
      "$live",
      "$local:txn-1",
    ]);
    expect(timeline?.window.activeEvents.map((event) => event.event_or_transaction_id)).toEqual([
      "$live",
      "$local:txn-1",
    ]);
    expect(useTimelineStore.getState().pendingLocalMessages[key]?.["txn-1"]).toMatchObject({
      event_or_transaction_id: "$local:txn-1",
      status: { Error: { message: "Failed to send" } },
    });
  });

  it("honors authoritative hitStart from openRoomTimeline for warm and empty opens", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    bridgeMocks.openRoomTimeline.mockResolvedValueOnce({
      subscriptionId: "sub-empty-start",
      generation: 1,
      hitStart: true,
      initialItems: [],
      initialEvents: [],
    });

    await useTimelineStore.getState().openTimeline("client-1", "!room:example.com");
    expect(useTimelineStore.getState().timelines[key]?.hitStart).toBe(true);
    expect(useTimelineStore.getState().timelines[key]?.window.hitStart).toBe(true);

    const warmEvent = textEvent("$warm", "Synced", "warm");
    bridgeMocks.openRoomTimeline.mockResolvedValueOnce({
      subscriptionId: "sub-warm-start",
      generation: 2,
      hitStart: true,
      initialItems: [
        { type: "TimelineStart", timeline_item_id: "start-2" },
        { type: "Event", event: warmEvent },
      ],
      initialEvents: [],
    });

    await useTimelineStore.getState().openTimeline("client-1", "!room:example.com");
    expect(useTimelineStore.getState().timelines[key]?.hitStart).toBe(true);
    expect(useTimelineStore.getState().timelines[key]?.events.map((event) => event.event_or_transaction_id)).toEqual([
      "$warm",
    ]);
  });

  it("reuses the still-live subscription on <1s switch-back without calling openRoomTimeline or unsubscribe", async () => {
    vi.useFakeTimers();
    bridgeMocks.unsubscribe.mockClear();
    const keyA = timelineRoomKey("client-1", "!room-a:example.com");
    const keyB = timelineRoomKey("client-1", "!room-b:example.com");
    const eventA = textEvent("$a1", "Synced", "room a");
    const eventB = textEvent("$b1", "Synced", "room b");

    bridgeMocks.openRoomTimeline
      .mockResolvedValueOnce({
        subscriptionId: "sub-a",
        generation: 11,
        initialItems: [{ type: "Event", event: eventA }],
        initialEvents: [],
      })
      .mockResolvedValueOnce({
        subscriptionId: "sub-b",
        generation: 12,
        initialItems: [{ type: "Event", event: eventB }],
        initialEvents: [],
      });

    expect(await useTimelineStore.getState().openTimeline("client-1", "!room-a:example.com")).toBe("opened");
    await useTimelineStore.getState().closeTimeline("client-1", "!room-a:example.com");
    expect(await useTimelineStore.getState().openTimeline("client-1", "!room-b:example.com")).toBe("opened");
    expect(useTimelineStore.getState().roomOrder).toEqual([keyA, keyB]);

    // Switch back to room A within the 1s close-grace window: zero IPC reopen or teardown.
    vi.advanceTimersByTime(500);
    expect(await useTimelineStore.getState().openTimeline("client-1", "!room-a:example.com")).toBe("opened");

    expect(bridgeMocks.openRoomTimeline).toHaveBeenCalledTimes(2);
    expect(bridgeMocks.unsubscribe).not.toHaveBeenCalled();
    expect(bridgeMocks.touchActiveRoomSubscription).toHaveBeenCalledTimes(1);
    expect(bridgeMocks.touchActiveRoomSubscription).toHaveBeenCalledWith(
      "client-1",
      "!room-a:example.com",
    );
    expect(useTimelineStore.getState().timelines[keyA]?.lifecycle).toBe("ready");
    expect(useTimelineStore.getState().timelines[keyA]?.generation).toBe(11);
    expect(useTimelineStore.getState().roomOrder).toEqual([keyB, keyA]);

    // The cancelled close timer must never unsubscribe sub-a later.
    vi.advanceTimersByTime(2_000);
    expect(bridgeMocks.unsubscribe).not.toHaveBeenCalledWith("sub-a");
  });

  it("reopens instead of reusing on forceRefresh, openError, event mode, or after the 1s grace timer expires", async () => {
    vi.useFakeTimers();
    const roomId = "!room-guards:example.com";
    const key = timelineRoomKey("client-1", roomId);
    const msg = textEvent("$m1", "Synced", "hello");

    bridgeMocks.openRoomTimeline.mockResolvedValueOnce({
      subscriptionId: "sub-1",
      generation: 1,
      initialItems: [{ type: "Event", event: msg }],
      initialEvents: [],
    });
    await useTimelineStore.getState().openTimeline("client-1", roomId);
    await useTimelineStore.getState().closeTimeline("client-1", roomId);
    vi.advanceTimersByTime(400);

    // 1. forceRefresh: true during <1s grace MUST tear down and reopen.
    bridgeMocks.openRoomTimeline.mockResolvedValueOnce({
      subscriptionId: "sub-2",
      generation: 2,
      initialItems: [{ type: "Event", event: msg }],
      initialEvents: [],
    });
    await useTimelineStore.getState().openTimeline("client-1", roomId, { forceRefresh: true });
    expect(bridgeMocks.openRoomTimeline).toHaveBeenCalledTimes(2);
    expect(bridgeMocks.unsubscribe).toHaveBeenCalledWith("sub-1");

    // 2. openError: true during <1s grace MUST reopen.
    useTimelineStore.setState((state) => ({
      timelines: {
        ...state.timelines,
        [key]: { ...state.timelines[key]!, openError: true },
      },
    }));
    await useTimelineStore.getState().closeTimeline("client-1", roomId);
    vi.advanceTimersByTime(400);
    bridgeMocks.openRoomTimeline.mockResolvedValueOnce({
      subscriptionId: "sub-3",
      generation: 3,
      initialItems: [{ type: "Event", event: msg }],
      initialEvents: [],
    });
    await useTimelineStore.getState().openTimeline("client-1", roomId);
    expect(bridgeMocks.openRoomTimeline).toHaveBeenCalledTimes(3);
    expect(bridgeMocks.unsubscribe).toHaveBeenCalledWith("sub-2");

    // 3. event focus mode during <1s grace MUST reopen live timeline.
    bridgeMocks.openRoomTimelineAroundEvent.mockResolvedValueOnce({
      subscriptionId: "sub-event",
      generation: 4,
      initialItems: [{ type: "Event", event: msg }],
      initialEvents: [],
    });
    await useTimelineStore.getState().openTimelineAroundEvent("client-1", roomId, "$m1");
    await useTimelineStore.getState().closeTimeline("client-1", roomId);
    vi.advanceTimersByTime(400);
    bridgeMocks.openRoomTimeline.mockResolvedValueOnce({
      subscriptionId: "sub-5",
      generation: 5,
      initialItems: [{ type: "Event", event: msg }],
      initialEvents: [],
    });
    await useTimelineStore.getState().openTimeline("client-1", roomId);
    expect(bridgeMocks.openRoomTimeline).toHaveBeenCalledTimes(4);
    expect(bridgeMocks.unsubscribe).toHaveBeenCalledWith("sub-event");

    // 4. Unfilled bottom (hitEnd === false) during <1s grace MUST reopen cleanly.
    useTimelineStore.setState((state) => ({
      timelines: {
        ...state.timelines,
        [key]: { ...state.timelines[key]!, hitEnd: false },
      },
    }));
    await useTimelineStore.getState().closeTimeline("client-1", roomId);
    vi.advanceTimersByTime(400);
    bridgeMocks.openRoomTimeline.mockResolvedValueOnce({
      subscriptionId: "sub-5b",
      generation: 6,
      initialItems: [{ type: "Event", event: msg }],
      initialEvents: [],
    });
    await useTimelineStore.getState().openTimeline("client-1", roomId);
    expect(bridgeMocks.openRoomTimeline).toHaveBeenCalledTimes(5);
    expect(bridgeMocks.unsubscribe).toHaveBeenCalledWith("sub-5");

    // 5. After the 1s close-grace timer fires, subscription is unsubscribed and reopen calls openRoomTimeline.
    await useTimelineStore.getState().closeTimeline("client-1", roomId);
    vi.advanceTimersByTime(1_000);
    expect(bridgeMocks.unsubscribe).toHaveBeenCalledWith("sub-5b");
    bridgeMocks.openRoomTimeline.mockResolvedValueOnce({
      subscriptionId: "sub-6",
      generation: 7,
      initialItems: [{ type: "Event", event: msg }],
      initialEvents: [],
    });
    await useTimelineStore.getState().openTimeline("client-1", roomId);
    expect(bridgeMocks.openRoomTimeline).toHaveBeenCalledTimes(6);
  });
});
