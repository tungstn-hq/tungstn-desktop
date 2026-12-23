import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  bridgeMocks,
  deferred,
  setupTimelineStoreTest,
  textEvent,
  timelineFromEvents,
} from "./timeline-store-test-harness";
import { timelineRoomKey, useTimelineStore } from "./timeline-store";

beforeEach(setupTimelineStoreTest);

describe("timeline remote-echo discard", () => {
  it("cleans up a stale local echo without aborting its remote replacement", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const remote = textEvent("$event:remote", "Synced", "delivered");
    remote.raw_json = { unsigned: { transaction_id: "txn-1" } };
    const failed = textEvent(
      "$local:txn-1",
      { Error: { message: "Message send timed out" } },
      "delivered",
    );
    useTimelineStore.setState({
      timelines: {
        [key]: timelineFromEvents([remote, failed]),
      },
      pendingLocalMessages: {
        [key]: { "txn-1": failed },
      },
    });

    const didDiscard = await useTimelineStore
      .getState()
      .discardLocalMessage("client-1", "!room:example.com", "txn-1");

    expect(didDiscard).toBe(true);
    expect(bridgeMocks.discardLocalMessage).not.toHaveBeenCalled();
    expect(useTimelineStore.getState().timelines[key]!.events).toEqual([remote]);
    expect(useTimelineStore.getState().pendingLocalMessages[key]).toBeUndefined();
  });

  it("treats a discard rejection as cleanup when a remote echo arrived meanwhile", async () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const discard = deferred<void>();
    bridgeMocks.discardLocalMessage.mockReturnValue(discard.promise);
    const failed = textEvent(
      "$local:txn-1",
      { Error: { message: "Message send timed out" } },
      "delivered",
    );
    useTimelineStore.setState({
      timelines: {
        [key]: timelineFromEvents([failed]),
      },
      pendingLocalMessages: {
        [key]: { "txn-1": failed },
      },
    });

    const discardPromise = useTimelineStore
      .getState()
      .discardLocalMessage("client-1", "!room:example.com", "txn-1");
    const remote = textEvent("$event:remote", "Synced", "delivered");
    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [{
      op: "Set",
      index: 0,
      value: { type: "Event", event: remote },
    }]);
    discard.reject(new Error("Local message can no longer be discarded"));

    await expect(discardPromise).resolves.toBe(true);
    expect(useTimelineStore.getState().timelines[key]!.events).toEqual([remote]);
    expect(useTimelineStore.getState().pendingLocalMessages[key]).toBeUndefined();
  });

  it("restores a failed local echo when discard fails without a remote replacement", async () => {
    bridgeMocks.discardLocalMessage.mockRejectedValue(new Error("discard failed"));
    const failed = textEvent(
      "$local:txn-1",
      { Error: { message: "Message send timed out" } },
      "pending",
    );
    useTimelineStore.setState({
      timelines: {
        [timelineRoomKey("client-1", "!room:example.com")]: timelineFromEvents([failed]),
      },
    });

    const didDiscard = await useTimelineStore
      .getState()
      .discardLocalMessage("client-1", "!room:example.com", "txn-1");

    const key = timelineRoomKey("client-1", "!room:example.com");
    expect(didDiscard).toBe(false);
    expect(useTimelineStore.getState().timelines[key]!.events).toEqual([failed]);
    expect(useTimelineStore.getState().timelines[key]!.window.activeEvents).toEqual([failed]);
  });

  it("clears the local timeout after a live remote replacement", () => {
    vi.useFakeTimers();
    try {
      Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
      const key = timelineRoomKey("client-1", "!room:example.com");
      const sending = textEvent("$local:txn-1", "Sending", "delivered");
      sending.timestamp = Date.now();
      useTimelineStore.setState({
        timelines: {
          [key]: timelineFromEvents([sending]),
        },
      });
      useTimelineStore.getState().syncLocalMessageTimeoutsForOpenTimelines();
      expect(vi.getTimerCount()).toBe(1);

      const remote = textEvent("$event:remote", "Synced", "delivered");
      useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [{
        op: "Set",
        index: 0,
        value: { type: "Event", event: remote },
      }]);

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
