import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bridgeMocks, deferred, setupTimelineStoreTest, textEvent } from "./timeline-store-test-harness";
import { timelineRoomKey, useTimelineStore } from "./timeline-store";
import { buildTimelineRoomViewState } from "./timeline-store-access";
import type { TimelineOpenResult } from "./timeline-store-lifecycle-types";

const client = "client-1", room = "!room:example.com", key = timelineRoomKey(client, room);
const saved = textEvent("$saved", "Synced"), newer = textEvent("$newer", "Synced");
const store = () => useTimelineStore.getState();
const ids = () => store().timelines[key]?.events.map((event) => event.remote_event_id);
const append = (id: string, generation: number) => store().applyDiffs(client, room,
  [{ op: "PushBack", value: { type: "Event", event: textEvent(id, "Synced") } }], generation);
beforeEach(setupTimelineStoreTest);
afterEach(() => { store().clearAll(); vi.restoreAllMocks(); });

it("buffers pre-reply diffs and ignores retired generations while retaining the view identity", async () => {
  bridgeMocks.openRoomTimelineAroundEvent.mockResolvedValue({ subscriptionId: "history", generation: 1, initialEvents: [saved, newer] });
  await store().openTimelineAroundEvent(client, room, "$saved");
  const viewKey = buildTimelineRoomViewState({ roomId: room, timeline: store().timelines[key] }).viewKey;
  const live = deferred<TimelineOpenResult>();
  bridgeMocks.openRoomTimeline.mockReturnValue(live.promise);
  bridgeMocks.paginateForward.mockResolvedValue({ hitBoundary: true });
  const catchingUp = store().paginateForward(client, room);
  await vi.waitFor(() => expect(bridgeMocks.openRoomTimeline).toHaveBeenCalledWith(client, room, "$saved"));
  append("$incoming-before-reply", 2);
  append("$retired", 1);
  expect(ids()).toEqual(["$saved", "$newer"]);
  live.resolve({ subscriptionId: "live", generation: 2, initialItems: [
    { type: "DateDivider", timeline_item_id: "day", timestamp: saved.timestamp },
    { type: "Event", event: saved },
    { type: "ReadMarker", timeline_item_id: "read" },
    { type: "Event", event: newer },
  ] });
  await catchingUp;
  append("$late-retired", 1);
  append("$incoming-after-reply", 2);
  expect(ids()).toEqual(["$saved", "$newer", "$incoming-before-reply", "$incoming-after-reply"]);
  expect(store().timelines[key]?.sourceItems?.map((item) => item.type)).toEqual([
    "DateDivider", "Event", "ReadMarker", "Event", "Event", "Event",
  ]);
  expect(buildTimelineRoomViewState({ roomId: room, timeline: store().timelines[key] }).viewKey).toBe(viewKey);
  expect(bridgeMocks.unsubscribe).toHaveBeenCalledWith("history");
});

it("retains the previous subscription and its queued updates when a focused replacement fails", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  bridgeMocks.openRoomTimeline.mockResolvedValue({ subscriptionId: "live", generation: 7, initialEvents: [newer] });
  await store().openTimeline(client, room);
  const focused = deferred<TimelineOpenResult>();
  bridgeMocks.openRoomTimelineAroundEvent.mockReturnValue(focused.promise);
  const opening = store().openTimelineAroundEvent(client, room, "$saved");
  append("$during-failure", 7);
  focused.reject(new Error("offline"));
  expect(await opening).toBe("failed");
  expect(ids()).toEqual(["$newer", "$during-failure"]);
  expect(store().timelines[key]?.mode.kind).toBe("live");
  expect(bridgeMocks.unsubscribe).not.toHaveBeenCalledWith("live");
  bridgeMocks.openRoomTimelineAroundEvent.mockResolvedValue({ subscriptionId: "retry", generation: 9, initialEvents: [saved, newer] });
  expect(await store().openTimelineAroundEvent(client, room, "$saved")).toBe("opened");
  expect(store().timelines[key]?.openError).toBeUndefined();
});

it("rejects an old snapshot after clearing and reopening the same account and room", async () => {
  const old = deferred<TimelineOpenResult>();
  bridgeMocks.openRoomTimeline.mockReturnValueOnce(old.promise);
  const opening = store().openTimeline(client, room);
  store().clearAll();
  bridgeMocks.openRoomTimeline.mockResolvedValueOnce({ subscriptionId: "new", generation: 2, initialEvents: [newer] });
  await store().openTimeline(client, room);
  old.resolve({ subscriptionId: "old", generation: 1, initialEvents: [saved] });
  expect(await opening).toBe("cancelled");
  expect(ids()).toEqual(["$newer"]);
  expect(bridgeMocks.unsubscribe).toHaveBeenCalledWith("old");
  expect(bridgeMocks.unsubscribe).not.toHaveBeenCalledWith("new");
});

it("does not apply a late pagination boundary to a replacement timeline", async () => {
  bridgeMocks.openRoomTimelineAroundEvent.mockResolvedValue({ subscriptionId: "history", generation: 1, initialEvents: [saved] });
  await store().openTimelineAroundEvent(client, room, "$saved");
  const pagination = deferred<{ hitBoundary: boolean }>();
  bridgeMocks.paginateForward.mockReturnValue(pagination.promise);
  const paginating = store().paginateForward(client, room);
  bridgeMocks.openRoomTimeline.mockResolvedValue({ subscriptionId: "live", generation: 2, initialEvents: [newer] });
  await store().openTimeline(client, room);
  pagination.resolve({ hitBoundary: false });
  await paginating;
  expect(store().timelines[key]?.hitEnd).toBe(true);
  expect(ids()).toEqual(["$newer"]);
});
