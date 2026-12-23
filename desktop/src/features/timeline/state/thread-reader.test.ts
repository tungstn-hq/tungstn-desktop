import { afterEach, describe, expect, it, vi } from "vitest";
import { CoreCommandError } from "@/core/bridge/common";
import type { TimelineEventData, TimelineItemData, TimelinePaginationResult, TimelineSubscription } from "@/core/types";
import { textEvent } from "@/core/events/handlers/event-handlers-test-fixtures";
import * as bridge from "@/core/bridge/rooms";
import { closeThread, loadThreadRoot, openThread, pageThread, receiveThreadDiffs, threadRootChanged, useThreadReader, type ThreadTarget } from "./thread-reader";

vi.mock("@/core/bridge/rooms", () => ({
  openThreadTimeline: vi.fn(), closeThreadTimeline: vi.fn(async () => undefined),
  openRoomTimelineAroundEvent: vi.fn(), paginateForward: vi.fn(),
  unsubscribe: vi.fn(async () => undefined), paginateBackward: vi.fn(), resolveThreadRoot: vi.fn(),
}));
function deferred<T = TimelineSubscription>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const reader = () => useThreadReader.getState().reader!;
const target = (clientId = "client", root = "$A"): ThreadTarget =>
  ({ clientId, roomId: "!room:fixture", scope: { kind: "thread", root_event_id: root }, parentGeneration: 9 });
const row = (id: string): TimelineItemData => ({ type: "Event", event: textEvent(id, "@reader:fixture", 1) });
function snapshot(view: ThreadTarget, generation: number): TimelineSubscription {
  return { view, generation, initialItems: [row("$initial")], subscriptionId: String(generation) };
}
function page(view: ThreadTarget, generation: number, hitBoundary: boolean): TimelinePaginationResult {
  return { view, generation, hitBoundary, direction: "Backward", requestId: "fixture", requestedLimit: 20,
    itemCountBefore: 1, itemCountAfter: 1, firstItemIdBefore: null, firstItemIdAfter: null, lastItemIdBefore: null, lastItemIdAfter: null };
}
afterEach(() => { if (reader()) closeThread(reader().target); vi.clearAllMocks(); });

describe("thread subscription delivery", () => {
  it("opens an exact old reply with its confirmed scope and pages newer replies in that same generation", async () => {
    const focused = { ...target(), focusEventId: "$old", navigationRevision: 4 };
    vi.mocked(bridge.openRoomTimelineAroundEvent).mockResolvedValueOnce({ ...snapshot(focused, 40), initialItems: [row("$old")] });
    vi.mocked(bridge.paginateForward).mockResolvedValueOnce({ ...page(focused, 40, true), direction: "Forward" });
    await openThread(focused);
    expect(bridge.openRoomTimelineAroundEvent).toHaveBeenCalledExactlyOnceWith("client", "!room:fixture", "$old", null, focused.scope, 9);
    expect(reader()).toMatchObject({ items: [row("$old")], hitEnd: false });
    await pageThread(reader().target, "forward");
    expect(bridge.paginateForward).toHaveBeenCalledExactlyOnceWith("client", "!room:fixture", { scope: focused.scope, generation: 40, limit: 20 });
    expect(reader().hitEnd).toBe(true);
  });

  const resumePosition = { eventId: "$parked", version: 1 as const, viewportOffset: -17.5, mode: "history" as const, latestTimestamp: 10 };

  it("opens a saved reply in its thread's event context without starting a search highlight", async () => {
    const resumed = { ...target(), resumePosition };
    vi.mocked(bridge.openRoomTimelineAroundEvent).mockResolvedValueOnce({ ...snapshot(resumed, 45), initialItems: [row("$parked")] });
    await openThread(resumed);
    expect(bridge.openRoomTimelineAroundEvent).toHaveBeenCalledExactlyOnceWith("client", "!room:fixture", "$parked", null, resumed.scope, 9);
    expect(bridge.openThreadTimeline).not.toHaveBeenCalled();
    expect(reader()).toMatchObject({ items: [row("$parked")], hitEnd: false, target: { resumePosition } });
    expect(reader().target.focusEventId).toBeUndefined();
  });

  it("recovers through the same scoped reader if the saved reply no longer resolves", async () => {
    const resumed = { ...target(), resumePosition };
    vi.mocked(bridge.openRoomTimelineAroundEvent).mockRejectedValueOnce(new Error("missing key"));
    vi.mocked(bridge.openThreadTimeline).mockResolvedValueOnce(snapshot(resumed, 46));
    await openThread(resumed);
    expect(bridge.openThreadTimeline).toHaveBeenCalledExactlyOnceWith(resumed, 9);
    expect(reader()).toMatchObject({ generation: 46, hitEnd: true, target: { resumePosition } });
  });

  it("restores a position on the root using the ordinary thread subscription", async () => {
    const view = target();
    const resumed = { ...view, resumePosition: { ...resumePosition, eventId: view.scope.root_event_id } };
    vi.mocked(bridge.openThreadTimeline).mockResolvedValueOnce(snapshot(resumed, 47));
    await openThread(resumed);
    expect(bridge.openRoomTimelineAroundEvent).not.toHaveBeenCalled();
    expect(reader()).toMatchObject({ generation: 47, hitEnd: true });
  });

  it("installs early diffs only after their snapshot and rejects retired, room and sibling traffic", async () => {
    const a = target();
    const pending = deferred();
    vi.mocked(bridge.openThreadTimeline).mockReturnValueOnce(pending.promise);
    const open = openThread(a);
    receiveThreadDiffs(a, 17, [{ op: "Clear" }]);
    receiveThreadDiffs(a, 18, [{ op: "PushBack", value: row("$before-response") }]);
    pending.resolve(snapshot(a, 18)); await open;
    receiveThreadDiffs({ ...a, scope: { kind: "room" } }, 18, [{ op: "Clear" }]);
    receiveThreadDiffs(target("client", "$B"), 18, [{ op: "Clear" }]);
    receiveThreadDiffs(a, 17, [{ op: "Clear" }]);
    expect(reader().items).toEqual([row("$initial"), row("$before-response")]);
    closeThread(reader().target);
    expect(bridge.closeThreadTimeline).toHaveBeenCalledWith(a, 18);
    receiveThreadDiffs(a, 18, [{ op: "PushBack", value: row("$late") }]);
    expect(reader()).toBeNull();
  });

  it.each([target("other"), { ...target("previous"), roomId: "!other:fixture" }])(
    "releases the old subscription by UUID after switching accounts or rooms", async (next) => {
    const previous = target("previous");
    const delayed = deferred();
    vi.mocked(bridge.openThreadTimeline).mockReturnValueOnce(delayed.promise).mockResolvedValueOnce(snapshot(next, 32));
    const oldOpen = openThread(previous);
    await vi.waitFor(() => expect(bridge.openThreadTimeline).toHaveBeenCalledWith(previous, 9));
    await openThread(next);
    delayed.resolve(snapshot(previous, 19)); await oldOpen;
    expect(bridge.unsubscribe).toHaveBeenCalledWith("19");
    expect(reader().target).toEqual(next);
    expect(reader().generation).toBe(32);
  });

  it("closes a pending A, opens B immediately and tears down the late A worker by UUID", async () => {
    const a = target("account", "$A");
    const b = target("account", "$B");
    const delayed = deferred();
    vi.mocked(bridge.openThreadTimeline).mockReturnValueOnce(delayed.promise).mockResolvedValueOnce(snapshot(b, 27));
    const openingA = openThread(a);
    await vi.waitFor(() => expect(bridge.openThreadTimeline).toHaveBeenCalledWith(a, 9));
    await openThread(b);
    expect(bridge.closeThreadTimeline).toHaveBeenCalledWith(a, undefined);
    receiveThreadDiffs(a, 26, [{ op: "Clear" }]);
    delayed.resolve(snapshot(a, 26));
    await openingA;
    expect(bridge.unsubscribe).toHaveBeenCalledWith("26");
    expect(reader().target).toEqual(b);
    expect(reader().items).toEqual([row("$initial")]);
  });

  it("rejects root and page results after switching rooms with overlapping event IDs", async () => {
    const a = target();
    const b = { ...a, roomId: "!other:fixture" };
    const original = deferred<TimelineEventData | null>();
    const history = deferred<TimelinePaginationResult>();
    vi.mocked(bridge.openThreadTimeline).mockResolvedValueOnce(snapshot(a, 31)).mockResolvedValueOnce(snapshot(b, 32));
    vi.mocked(bridge.resolveThreadRoot).mockReturnValueOnce(original.promise);
    vi.mocked(bridge.paginateBackward).mockReturnValueOnce(history.promise);
    await openThread(a);
    const oldTarget = reader().target;
    const resolving = loadThreadRoot(oldTarget);
    const paging = pageThread(oldTarget);
    await openThread(b);
    threadRootChanged(a, 31, "Redacted");
    original.resolve(textEvent("$A", "@a:fixture", 1));
    history.resolve(page(a, 31, true));
    await Promise.all([resolving, paging]);
    expect(reader()).toMatchObject({ target: b, generation: 32, items: [row("$initial")], hitStart: false, paging: false });
    expect(reader().root).toBeUndefined();
    expect(bridge.closeThreadTimeline).toHaveBeenCalledWith(a, 31);
  });

  it.each([403, 404])("keeps authorized replies and can retry a concealed root (%i)", async (status) => {
    const a = target();
    vi.mocked(bridge.openThreadTimeline).mockResolvedValueOnce(snapshot(a, 3));
    const recovered = textEvent("$A", "@a:fixture", 1);
    vi.mocked(bridge.resolveThreadRoot).mockRejectedValueOnce(new CoreCommandError({
      kind: "MatrixApi", code: null, matrixErrorCode: null, httpStatusCode: status, message: "server detail",
    })).mockResolvedValueOnce(recovered);
    await openThread(a);
    const active = reader().target;
    await loadThreadRoot(active);
    expect(reader().root).toEqual({ state: "unavailable" });
    expect(reader().items).toEqual([row("$initial")]);
    await loadThreadRoot(active);
    expect(reader().root).toEqual({ state: "ready", event: recovered });
    expect(bridge.resolveThreadRoot).toHaveBeenCalledWith(active, 3);
  });

  it("invalidates pending lookups on SDK changes and keeps a redacted root concealed", async () => {
    const a = target();
    vi.mocked(bridge.openThreadTimeline).mockResolvedValueOnce(snapshot(a, 9));
    const beforeKey = deferred<TimelineEventData | null>();
    const afterKey = deferred<TimelineEventData | null>();
    vi.mocked(bridge.resolveThreadRoot).mockReturnValueOnce(beforeKey.promise).mockReturnValueOnce(afterKey.promise);
    await openThread(a);
    const active = reader().target;
    const first = loadThreadRoot(active);
    threadRootChanged(a, 9, "KeysReceived");
    expect(reader().root?.state).toBe("loading");
    threadRootChanged(a, 9, "Redacted");
    beforeKey.resolve(textEvent("$A", "@a:fixture", 1));
    afterKey.resolve(textEvent("$A", "@a:fixture", 1));
    await first;
    await afterKey.promise;
    threadRootChanged(a, 9, "Edited");
    await loadThreadRoot(active);
    expect(reader().root).toEqual({ state: "redacted" });
    expect(bridge.resolveThreadRoot).toHaveBeenCalledTimes(2);
  });

  it("allows an empty continuation, retries a failed page and honors the terminal boundary", async () => {
    const a = target();
    vi.mocked(bridge.openThreadTimeline).mockResolvedValueOnce(snapshot(a, 7));
    vi.mocked(bridge.paginateBackward).mockResolvedValueOnce(page(a, 7, false))
      .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(page(a, 7, true));
    await openThread(a);
    const identity = reader().target;
    await pageThread(identity);
    expect(reader().hitStart).toBe(false);
    await pageThread(identity);
    expect(reader().error).toBe("page");
    await pageThread(identity);
    expect(reader().hitStart).toBe(true);
    await pageThread(identity);
    expect(bridge.paginateBackward).toHaveBeenCalledTimes(3);
    expect(bridge.paginateBackward).toHaveBeenCalledWith(a.clientId, a.roomId, { generation: 7, scope: a.scope, limit: 20 });
  });
});
