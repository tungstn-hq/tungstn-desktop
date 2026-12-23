import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRoomStore } from "@/stores/room-store";
import {
  baseRoom,
  bridgeMocks,
  deferred,
  setupTimelineStoreTest,
  textEvent,
  timelineFromEvents,
} from "./timeline-store-test-harness";
import { timelineRoomKey, useTimelineStore } from "./timeline-store";
import {
  LOCAL_MESSAGE_RETRY_TIMEOUT_MESSAGE,
  LOCAL_MESSAGE_RETRY_TIMEOUT_MS,
} from "./timeline-store-retry-actions";

beforeEach(() => {
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  setupTimelineStoreTest();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("timeline retry", () => {
  it("uses a 60 second fallback timeout", () => {
    expect(LOCAL_MESSAGE_RETRY_TIMEOUT_MS).toBe(60_000);
  });

  it("retries a failed local echo in-place without creating a new timeline item", async () => {
    bridgeMocks.retryLocalMessage.mockResolvedValue(undefined);
    useTimelineStore.setState({
      timelines: {
        [timelineRoomKey("client-1", "!room:example.com")]: {
          ...timelineFromEvents([
            textEvent("$event:remote", "Synced", "remote"),
            textEvent("$local:txn-1", { Error: { message: "Failed to send" } }, "failed"),
          ]),
        },
      },
    });

    const key = timelineRoomKey("client-1", "!room:example.com");
    const before = useTimelineStore.getState().timelines[key]!.events;
    expect(before).toHaveLength(2);

    const didRetry = await useTimelineStore
      .getState()
      .retryLocalMessage("client-1", "!room:example.com", "txn-1");
    expect(didRetry).toBe(true);
    expect(bridgeMocks.retryLocalMessage).toHaveBeenCalledWith(
      "client-1",
      "!room:example.com",
      "txn-1",
    );

    const after = useTimelineStore.getState().timelines[key]!.events;
    expect(after).toHaveLength(2);
    expect(after.filter((entry) => entry.event_or_transaction_id === "$local:txn-1")).toHaveLength(1);
    expect(after[1]?.status).toBe("Sending");
  });

  it("marks a retried local echo failed when it stays pending past the retry timeout", async () => {
    vi.useFakeTimers();
    const retry = deferred<void>();
    bridgeMocks.retryLocalMessage.mockReturnValue(retry.promise);
    useTimelineStore.setState({
      timelines: {
        [timelineRoomKey("client-1", "!room:example.com")]: {
          ...timelineFromEvents([
            textEvent("$event:remote", "Synced", "remote"),
            textEvent("$local:txn-1", { Error: { message: "Failed to send" } }, "failed"),
          ]),
        },
      },
    });

    const retryPromise = useTimelineStore
      .getState()
      .retryLocalMessage("client-1", "!room:example.com", "txn-1");

    const key = timelineRoomKey("client-1", "!room:example.com");
    expect(useTimelineStore.getState().timelines[key]!.events[1]?.status).toBe("Sending");

    vi.advanceTimersByTime(LOCAL_MESSAGE_RETRY_TIMEOUT_MS);
    expect(useTimelineStore.getState().timelines[key]!.events[1]?.status).toEqual({
      Error: { message: LOCAL_MESSAGE_RETRY_TIMEOUT_MESSAGE },
    });

    retry.resolve();
    await retryPromise;
  });

  it("retries failed local echoes across open timelines without touching sending echoes", async () => {
    bridgeMocks.retryLocalMessage.mockResolvedValue(undefined);
    useRoomStore.setState({
      rooms: [
        baseRoom({ room_id: "!room:example.com", client_id: "client-1" }),
        baseRoom({ room_id: "!room2:example.com", client_id: "client-2" }),
      ],
    });
    useTimelineStore.setState({
      timelines: {
        [timelineRoomKey("client-1", "!room:example.com")]: {
          ...timelineFromEvents([
            textEvent("$local:txn-a", { Error: { message: "Failed to send" } }, "a"),
            textEvent("$event:a", "Synced", "synced"),
          ]),
        },
        [timelineRoomKey("client-2", "!room2:example.com")]: {
          ...timelineFromEvents([
            textEvent("$local:txn-b", { Error: { message: "Failed to send" } }, "b"),
            textEvent("$local:txn-c", "Sending", "c"),
          ]),
        },
      },
    });

    await useTimelineStore.getState().retryFailedMessagesForOpenTimelines();

    expect(bridgeMocks.retryLocalMessage).toHaveBeenCalledTimes(2);
    expect(bridgeMocks.retryLocalMessage).toHaveBeenCalledWith(
      "client-1",
      "!room:example.com",
      "txn-a",
    );
    expect(bridgeMocks.retryLocalMessage).toHaveBeenCalledWith(
      "client-2",
      "!room2:example.com",
      "txn-b",
    );
    expect(bridgeMocks.retryLocalMessage).not.toHaveBeenCalledWith(
      "client-2",
      "!room2:example.com",
      "txn-c",
    );
  });

  it("marks an initial sending local echo failed when it stays pending past the timeout", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-29T12:00:00.000Z"));
    useTimelineStore.setState({
      timelines: {
        [timelineRoomKey("client-1", "!room:example.com")]: {
          ...timelineFromEvents([
            textEvent("$event:remote", "Synced", "remote"),
          ]),
        },
      },
    });

    const pending = {
      ...textEvent("$local:txn-1", "Sending", "pending"),
      timestamp: Date.now(),
    };
    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [
      { op: "PushBack", value: { type: "Event", event: pending } },
    ]);

    const key = timelineRoomKey("client-1", "!room:example.com");
    expect(useTimelineStore.getState().timelines[key]!.events[1]?.status).toBe("Sending");

    vi.advanceTimersByTime(LOCAL_MESSAGE_RETRY_TIMEOUT_MS - 1);
    expect(useTimelineStore.getState().timelines[key]!.events[1]?.status).toBe("Sending");

    vi.advanceTimersByTime(1);
    expect(useTimelineStore.getState().timelines[key]!.events[1]?.status).toEqual({
      Error: { message: LOCAL_MESSAGE_RETRY_TIMEOUT_MESSAGE },
    });
  });

  it("marks a stale sending local echo failed when timeout sync runs after a lost timer", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-29T12:00:00.000Z"));
    const stale = {
      ...textEvent("$local:txn-1", "Sending", "pending"),
      timestamp: Date.now() - LOCAL_MESSAGE_RETRY_TIMEOUT_MS - 1,
    };
    useTimelineStore.setState({
      timelines: {
        [timelineRoomKey("client-1", "!room:example.com")]: {
          ...timelineFromEvents([stale]),
        },
      },
    });

    const key = timelineRoomKey("client-1", "!room:example.com");
    useTimelineStore.getState().syncLocalMessageTimeoutsForOpenTimelines();

    expect(useTimelineStore.getState().timelines[key]!.events[0]?.status).toEqual({
      Error: { message: LOCAL_MESSAGE_RETRY_TIMEOUT_MESSAGE },
    });
  });

  it("marks sending local echoes failed immediately when the app is offline", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-29T12:00:00.000Z"));
    useTimelineStore.setState({
      timelines: {
        [timelineRoomKey("client-1", "!room:example.com")]: {
          ...timelineFromEvents([
            textEvent("$event:remote", "Synced", "remote"),
          ]),
        },
      },
    });

    const pending = {
      ...textEvent("$local:txn-1", "Sending", "pending"),
      timestamp: Date.now(),
    };
    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [
      { op: "PushBack", value: { type: "Event", event: pending } },
    ]);
    Object.defineProperty(navigator, "onLine", { value: false, configurable: true });

    const key = timelineRoomKey("client-1", "!room:example.com");
    useTimelineStore.getState().syncLocalMessageTimeoutsForOpenTimelines();

    expect(useTimelineStore.getState().timelines[key]!.events[1]?.status).toEqual({
      Error: { message: LOCAL_MESSAGE_RETRY_TIMEOUT_MESSAGE },
    });
  });

  it("discards a failed local echo in-place by transaction id", async () => {
    bridgeMocks.discardLocalMessage.mockResolvedValue(undefined);
    useTimelineStore.setState({
      timelines: {
        [timelineRoomKey("client-1", "!room:example.com")]: {
          ...timelineFromEvents([
            textEvent("$event:remote", "Synced", "remote"),
            textEvent("$local:txn-1", { Error: { message: "Message send timed out" } }, "pending"),
          ]),
        },
      },
    });

    const didDiscard = await useTimelineStore
      .getState()
      .discardLocalMessage("client-1", "!room:example.com", "txn-1");

    expect(didDiscard).toBe(true);
    expect(bridgeMocks.discardLocalMessage).toHaveBeenCalledWith(
      "client-1",
      "!room:example.com",
      "txn-1",
    );

    const key = timelineRoomKey("client-1", "!room:example.com");
    const after = useTimelineStore.getState().timelines[key]!.events;
    expect(after.map((event) => event.event_or_transaction_id)).toEqual(["$event:remote"]);
  });

  it("hides a discarded failed local echo from the render window before the bridge resolves", async () => {
    const discard = deferred<void>();
    bridgeMocks.discardLocalMessage.mockReturnValue(discard.promise);
    useTimelineStore.setState({
      timelines: {
        [timelineRoomKey("client-1", "!room:example.com")]: {
          ...timelineFromEvents([
            textEvent("$event:remote", "Synced", "remote"),
            textEvent("$local:txn-1", { Error: { message: "Message send timed out" } }, "pending"),
          ]),
        },
      },
    });

    const discardPromise = useTimelineStore
      .getState()
      .discardLocalMessage("client-1", "!room:example.com", "txn-1");

    const key = timelineRoomKey("client-1", "!room:example.com");
    const during = useTimelineStore.getState().timelines[key]!;
    expect(during.events.map((event) => event.event_or_transaction_id)).toEqual([
      "$event:remote",
      "$local:txn-1",
    ]);
    expect(during.window.activeEvents.map((event) => event.event_or_transaction_id)).toEqual([
      "$event:remote",
    ]);

    discard.resolve();
    await discardPromise;

    const after = useTimelineStore.getState().timelines[key]!;
    expect(after.events.map((event) => event.event_or_transaction_id)).toEqual(["$event:remote"]);
    expect(after.window.activeEvents.map((event) => event.event_or_transaction_id)).toEqual(["$event:remote"]);
  });

  it("does not discard a local echo that is still sending", async () => {
    bridgeMocks.discardLocalMessage.mockResolvedValue(undefined);
    useTimelineStore.setState({
      timelines: {
        [timelineRoomKey("client-1", "!room:example.com")]: {
          ...timelineFromEvents([
            textEvent("$event:remote", "Synced", "remote"),
            textEvent("$local:txn-1", "Sending", "pending"),
          ]),
        },
      },
    });

    const didDiscard = await useTimelineStore
      .getState()
      .discardLocalMessage("client-1", "!room:example.com", "txn-1");

    expect(didDiscard).toBe(false);
    expect(bridgeMocks.discardLocalMessage).not.toHaveBeenCalled();

    const key = timelineRoomKey("client-1", "!room:example.com");
    const after = useTimelineStore.getState().timelines[key]!.events;
    expect(after.map((event) => event.event_or_transaction_id)).toEqual([
      "$event:remote",
      "$local:txn-1",
    ]);
  });
});
