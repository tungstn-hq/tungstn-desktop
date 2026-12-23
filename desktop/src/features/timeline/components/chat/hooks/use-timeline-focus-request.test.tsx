// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TimelineEventData } from "@/core/types";
import type { TimelinePanelHandle } from "../../messages/timeline-panel";
import { useTimelineFocusRequest } from "./use-timeline-focus-request";

type FocusRequestOptions = Parameters<typeof useTimelineFocusRequest>[0];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function eventWithId(eventId: string): TimelineEventData {
  return {
    timeline_item_id: eventId,
    event_or_transaction_id: eventId,
    remote_event_id: eventId,
    transaction_id: null,
    is_remote: true,
    local_send_state: null,
    sender_id: "@user:example.com",
    sender_name: "User",
    sender_avatar_url: null,
    timestamp: 1,
    content: { type: "Text", body: eventId, formatted_body: null, format: null },
    status: "Synced",
    is_edited: false,
    reactions: [],
    reply_to_event_id: null,
    reply_details: null,
    is_redacted: false,
    mentioned_user_ids: [],
    room_mention: false,
    raw_json: null,
  };
}

function Harness(options: FocusRequestOptions) {
  const focus = useTimelineFocusRequest(options);
  return focus.unavailable ? createElement("div", { role: "alert" }, "Message unavailable") : null;
}

describe("useTimelineFocusRequest", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function options(overrides: Partial<FocusRequestOptions> = {}): FocusRequestOptions {
    const scrollToEvent = vi.fn(() => true);
    const timelinePanel: TimelinePanelHandle = {
      scrollToBottom: vi.fn(),
      scrollToEvent,
    };
    return {
      clearEventFocusRequest: vi.fn(),
      clientId: "client",
      events: [eventWithId("$target")],
      isRefreshing: false,
      openTimelineAroundEvent: vi.fn().mockResolvedValue(undefined),
      pendingFocusRequest: { eventId: "$target", nonce: 1 },
      revealLoadedEvent: vi.fn(() => true),
      roomId: "!room:example.com",
      timelinePanelRef: { current: timelinePanel },
      ...overrides,
    };
  }


  it.each([true, false])("never substitutes a visible neighbor for an exact filtered target (exact=%s)", async (exact) => {
    const hidden = { ...eventWithId("$target"), sender_id: "@ignored:example.com" };
    const props = options({
      events: [eventWithId("$before"), hidden, eventWithId("$after")],
      ignoredUserIds: new Set([hidden.sender_id]),
      pendingFocusRequest: { eventId: "$target", nonce: 1, exact },
    });
    await act(async () => root.render(createElement(Harness, props)));
    if (exact) {
      expect(container.querySelector('[role="alert"]')?.textContent).toBe("Message unavailable");
      expect(props.revealLoadedEvent).not.toHaveBeenCalled();
      expect(props.timelinePanelRef.current?.scrollToEvent).not.toHaveBeenCalled();
      expect(props.timelinePanelRef.current?.scrollToBottom).not.toHaveBeenCalled();
    } else {
      expect(props.timelinePanelRef.current?.scrollToEvent).toHaveBeenCalledWith("$before", expect.anything());
    }
    expect(props.clearEventFocusRequest).toHaveBeenCalledWith("client", "!room:example.com", 1);
  });

  it("scrolls a loaded target after revealing its render window", async () => {
    const props = options();

    await act(async () => {
      root.render(createElement(Harness, props));
    });

    expect(props.revealLoadedEvent).toHaveBeenCalledWith(
      "client",
      "!room:example.com",
      "$target",
    );
    expect(props.timelinePanelRef.current?.scrollToEvent).toHaveBeenCalledWith(
      "$target",
      { smooth: false, verifyCenter: true },
    );
    expect(props.clearEventFocusRequest).toHaveBeenCalledWith(
      "client",
      "!room:example.com",
      1,
    );
    expect(props.openTimelineAroundEvent).not.toHaveBeenCalled();
  });

  it("returns to latest only when the actual loaded tail matches the saved event", async () => {
    const props = options({ pendingFocusRequest: { eventId: "$target", nonce: 1, restoreLatest: true } });
    await act(async () => { root.render(createElement(Harness, props)); });
    expect(props.timelinePanelRef.current?.scrollToBottom).toHaveBeenCalledOnce();
    expect(props.timelinePanelRef.current?.scrollToEvent).not.toHaveBeenCalled();
  });

  it("keeps the saved boundary when newer messages arrived while closed", async () => {
    const props = options({
      events: [eventWithId("$target"), eventWithId("$unseen")],
      pendingFocusRequest: { eventId: "$target", nonce: 1, restoreLatest: true, viewportOffset: 12 },
    });
    await act(async () => { root.render(createElement(Harness, props)); });
    expect(props.timelinePanelRef.current?.scrollToBottom).not.toHaveBeenCalled();
    expect(props.timelinePanelRef.current?.scrollToEvent).toHaveBeenCalledWith("$target", {
      smooth: false, verifyCenter: false, viewportOffset: 12,
    });
  });

  it.each([true, false])("restores the last visible room card to the bottom only at the live end (live=%s)", async (atLiveEnd) => {
    const card = eventWithId("$root");
    const hiddenReply = { ...eventWithId("$reply"), thread_root_event_id: "$root" };
    const props = options({
      events: [card, hiddenReply],
      renderedItems: [{ type: "Event", event: card }],
      atLiveEnd,
      pendingFocusRequest: { eventId: "$root", nonce: 1, restoreLatest: true, viewportOffset: 12 },
    });
    await act(async () => root.render(createElement(Harness, props)));
    expect(props.timelinePanelRef.current?.scrollToBottom).toHaveBeenCalledTimes(atLiveEnd ? 1 : 0);
    expect(props.timelinePanelRef.current?.scrollToEvent).toHaveBeenCalledTimes(atLiveEnd ? 0 : 1);
  });

  it("waits for readiness when a loaded target cannot be revealed", async () => {
    const props = options({ revealLoadedEvent: vi.fn(() => false) });

    await act(async () => {
      root.render(createElement(Harness, props));
    });
    await act(async () => {
      root.render(createElement(Harness, {
        ...props,
        events: [...props.events],
        isRefreshing: true,
      }));
    });

    expect(props.openTimelineAroundEvent).not.toHaveBeenCalled();
    expect(props.clearEventFocusRequest).not.toHaveBeenCalled();
    await act(async () => root.render(createElement(Harness, {
      ...props, revealLoadedEvent: vi.fn(() => true), revealRevision: "ready",
    })));
    expect(props.clearEventFocusRequest).toHaveBeenCalledOnce();
  });

  it("falls back exactly once when the target is not loaded", async () => {
    const props = options({ events: [], openTimelineAroundEvent: vi.fn(() => deferred<"opened">().promise) });

    await act(async () => {
      root.render(createElement(Harness, props));
    });
    await act(async () => {
      root.render(createElement(Harness, { ...props, events: [], isRefreshing: true }));
    });

    expect(props.revealLoadedEvent).not.toHaveBeenCalled();
    expect(props.openTimelineAroundEvent).toHaveBeenCalledTimes(1);
    expect(props.clearEventFocusRequest).not.toHaveBeenCalled();
  });

  it("waits for a committed render instead of treating a loaded target as missing", async () => {
    const scrollToEvent = vi.fn(() => false);
    const props = options({
      timelinePanelRef: {
        current: { scrollToBottom: vi.fn(), scrollToEvent },
      },
    });

    await act(async () => {
      root.render(createElement(Harness, props));
    });
    await act(async () => {
      vi.runAllTimers();
    });

    expect(scrollToEvent).toHaveBeenCalledOnce();
    expect(props.openTimelineAroundEvent).not.toHaveBeenCalled();
    expect(props.clearEventFocusRequest).not.toHaveBeenCalled();
    scrollToEvent.mockReturnValue(true);
    await act(async () => root.render(createElement(Harness, { ...props, renderRevision: 1 })));
    expect(props.clearEventFocusRequest).toHaveBeenCalledOnce();
  });

  it("waits for the focused snapshot to commit before clearing its request", async () => {
    const focusedOpen = deferred<"opened">();
    const scrollToEvent = vi.fn(() => false);
    const props = options({
      events: [],
      openTimelineAroundEvent: vi.fn(() => focusedOpen.promise),
      timelinePanelRef: {
        current: { scrollToBottom: vi.fn(), scrollToEvent },
      },
    });

    await act(async () => {
      root.render(createElement(Harness, props));
    });
    focusedOpen.resolve("opened");
    await act(async () => {
      await focusedOpen.promise;
      root.render(createElement(Harness, {
        ...props,
        events: [eventWithId("$target")],
      }));
    });
    await act(async () => {
      vi.runAllTimers();
    });

    expect(props.openTimelineAroundEvent).toHaveBeenCalledTimes(1);
    expect(scrollToEvent).toHaveBeenCalledOnce();
    expect(props.clearEventFocusRequest).not.toHaveBeenCalled();
    scrollToEvent.mockReturnValue(true);
    await act(async () => root.render(createElement(Harness, {
      ...props, events: [eventWithId("$target")], renderRevision: 2,
    })));
    expect(props.clearEventFocusRequest).toHaveBeenCalledTimes(1);
    expect(props.clearEventFocusRequest).toHaveBeenCalledWith(
      "client",
      "!room:example.com",
      1,
    );
  });

  it.each([true, false])("maps an omitted threaded reply to its rendered thread root instead of deadlocking (restoreLatest=%s)", async (restoreLatest) => {
    const rootEvent = eventWithId("$root");
    const reply = { ...eventWithId("$reply"), thread_root_event_id: "$root" };
    const newer = eventWithId("$newer");
    const renderedIds = new Set(["$root", "$newer"]);
    const scrollToEvent = vi.fn((eventId: string) => renderedIds.has(eventId));
    const props = options({
      events: [rootEvent, reply, newer],
      renderedItems: [{ type: "Event", event: rootEvent }, { type: "Event", event: newer }],
      pendingFocusRequest: { eventId: "$reply", nonce: 1, restoreLatest, viewportOffset: 12 },
      timelinePanelRef: {
        current: { scrollToBottom: vi.fn(), scrollToEvent },
      },
    });

    await act(async () => root.render(createElement(Harness, props)));

    expect(scrollToEvent).toHaveBeenCalledWith("$root", {
      smooth: false,
      verifyCenter: false,
      viewportOffset: 12,
    });
    expect(props.clearEventFocusRequest).toHaveBeenCalledWith("client", "!room:example.com", 1);
  });

  it("falls back to the nearest rendered neighbor when a threaded reply and its root are omitted", async () => {
    const before = eventWithId("$before");
    const reply = { ...eventWithId("$reply"), thread_root_event_id: "$off-window-root" };
    const after = eventWithId("$after");
    const renderedIds = new Set(["$before", "$after"]);
    const scrollToEvent = vi.fn((eventId: string) => renderedIds.has(eventId));
    const props = options({
      events: [before, reply, after],
      renderedItems: [{ type: "Event", event: before }, { type: "Event", event: after }],
      pendingFocusRequest: { eventId: "$reply", nonce: 1, restoreLatest: true, viewportOffset: 12 },
      timelinePanelRef: {
        current: { scrollToBottom: vi.fn(), scrollToEvent },
      },
    });

    await act(async () => root.render(createElement(Harness, props)));

    expect(scrollToEvent).toHaveBeenCalledWith("$before", {
      smooth: false,
      verifyCenter: false,
      viewportOffset: 12,
    });
    expect(props.clearEventFocusRequest).toHaveBeenCalledWith("client", "!room:example.com", 1);
  });

  it("skips omitted threaded replies when falling back from a hidden state event", async () => {
    const rootEvent = eventWithId("$root");
    const reply = { ...eventWithId("$reply"), thread_root_event_id: "$root" };
    const stateEvent: TimelineEventData = {
      ...eventWithId("$state"),
      content: { type: "State", state_type: "m.room.topic", description: "topic" },
    };
    const after = eventWithId("$after");
    const renderedIds = new Set(["$root", "$after"]);
    const scrollToEvent = vi.fn((eventId: string) => renderedIds.has(eventId));
    const props = options({
      events: [rootEvent, reply, stateEvent, after],
      renderedItems: [
        { type: "Event", event: rootEvent },
        { type: "Event", event: stateEvent },
        { type: "Event", event: after },
      ],
      showStateEvents: false,
      pendingFocusRequest: { eventId: "$state", nonce: 1, viewportOffset: 12 },
      timelinePanelRef: {
        current: { scrollToBottom: vi.fn(), scrollToEvent },
      },
    });

    await act(async () => root.render(createElement(Harness, props)));

    expect(scrollToEvent).toHaveBeenCalledWith("$root", {
      smooth: false,
      verifyCenter: false,
      viewportOffset: 12,
    });
    expect(props.clearEventFocusRequest).toHaveBeenCalledWith("client", "!room:example.com", 1);
  });

  it("scrolls to bottom and clears focus when no rendered rows remain for a non-exact omitted reply", async () => {
    const reply = { ...eventWithId("$reply"), thread_root_event_id: "$off-window-root" };
    const scrollToBottom = vi.fn();
    const scrollToEvent = vi.fn(() => false);
    const props = options({
      events: [reply],
      renderedItems: [],
      atLiveEnd: false,
      pendingFocusRequest: { eventId: "$reply", nonce: 1, restoreLatest: true, viewportOffset: 12 },
      timelinePanelRef: {
        current: { scrollToBottom, scrollToEvent },
      },
    });

    await act(async () => root.render(createElement(Harness, props)));

    expect(scrollToBottom).toHaveBeenCalledOnce();
    expect(scrollToEvent).not.toHaveBeenCalled();
    expect(props.clearEventFocusRequest).toHaveBeenCalledWith("client", "!room:example.com", 1);
  });

  it("preserves exact-navigation missing failure when an exact target is omitted from renderedItems", async () => {
    const rootEvent = eventWithId("$root");
    const reply = { ...eventWithId("$reply"), thread_root_event_id: "$root" };
    const newer = eventWithId("$newer");
    const props = options({
      events: [rootEvent, reply, newer],
      renderedItems: [{ type: "Event", event: rootEvent }, { type: "Event", event: newer }],
      pendingFocusRequest: { eventId: "$reply", nonce: 1, exact: true },
    });

    await act(async () => root.render(createElement(Harness, props)));

    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Message unavailable");
    expect(props.revealLoadedEvent).not.toHaveBeenCalled();
    expect(props.timelinePanelRef.current?.scrollToEvent).not.toHaveBeenCalled();
    expect(props.timelinePanelRef.current?.scrollToBottom).not.toHaveBeenCalled();
    expect(props.clearEventFocusRequest).toHaveBeenCalledWith("client", "!room:example.com", 1);
  });

  it("reveals an out-of-window loaded target before evaluating renderedItems projection", async () => {
    const oldEvent = eventWithId("$old");
    const recentEvent = eventWithId("$recent");
    const scrollToEvent = vi.fn((eventId: string) => eventId === "$old");
    const props = options({
      events: [oldEvent, recentEvent],
      windowItems: [{ type: "Event", event: recentEvent }],
      renderedItems: [{ type: "Event", event: recentEvent }],
      pendingFocusRequest: { eventId: "$old", nonce: 1, exact: true },
      timelinePanelRef: {
        current: { scrollToBottom: vi.fn(), scrollToEvent },
      },
    });

    await act(async () => root.render(createElement(Harness, props)));

    expect(props.revealLoadedEvent).toHaveBeenCalledWith("client", "!room:example.com", "$old");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(scrollToEvent).not.toHaveBeenCalled();
    expect(props.clearEventFocusRequest).not.toHaveBeenCalled();

    await act(async () => root.render(createElement(Harness, {
      ...props,
      windowItems: [{ type: "Event", event: oldEvent }],
      renderedItems: [{ type: "Event", event: oldEvent }],
    })));

    expect(scrollToEvent).toHaveBeenCalledWith("$old", { smooth: false, verifyCenter: true });
    expect(props.clearEventFocusRequest).toHaveBeenCalledWith("client", "!room:example.com", 1);
  });
});
