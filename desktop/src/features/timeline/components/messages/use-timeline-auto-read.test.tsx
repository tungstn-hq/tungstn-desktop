// @vitest-environment happy-dom
import { act, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { item, textEvent } from "./message-panel-test-utils";
import type { ScrollPanel } from "./scroll-panel";
import {
    findLastRenderedRemoteEventRow,
    isTailRowGenuinelyVisible,
    TIMELINE_AUTO_READ_DWELL_MS,
    useTimelineAutoRead,
    type UseTimelineAutoReadOptions,
} from "./use-timeline-auto-read";

function encryptedEvent(id: string, senderId = "@alice:example.org"): TimelineEventData {
    return {
        ...textEvent({ id, senderId }),
        content: {
            type: "Encrypted",
            reason: "Unable to decrypt",
            cause: "missing_room_key",
        },
    };
}

function setVisibilityState(state: DocumentVisibilityState) {
    Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => state,
    });
}

describe("isTailRowGenuinelyVisible", () => {
    const viewport = { top: 0, bottom: 500 };

    it("accepts a normal tail row fully within the viewport and within 2px tolerance", () => {
        expect(isTailRowGenuinelyVisible({ top: 440, bottom: 480 }, viewport)).toBe(true);
        expect(isTailRowGenuinelyVisible({ top: 462, bottom: 502 }, viewport)).toBe(true);
        expect(isTailRowGenuinelyVisible({ top: -2, bottom: 38 }, viewport)).toBe(true);
    });

    it("rejects 1px and shallow bottom or top slivers as well as offscreen rows", () => {
        expect(isTailRowGenuinelyVisible({ top: 499, bottom: 539 }, viewport)).toBe(false);
        expect(isTailRowGenuinelyVisible({ top: 490, bottom: 530 }, viewport)).toBe(false);
        expect(isTailRowGenuinelyVisible({ top: -39, bottom: 1 }, viewport)).toBe(false);
        expect(isTailRowGenuinelyVisible({ top: 600, bottom: 640 }, viewport)).toBe(false);
        expect(isTailRowGenuinelyVisible({ top: -80, bottom: -40 }, viewport)).toBe(false);
    });

    it("handles extra-tall messages (> 75% of viewport) by requiring genuine visible overlap", () => {
        // 600px tall (> 375px): 100px visible (>= 80px) -> true
        expect(isTailRowGenuinelyVisible({ top: 400, bottom: 1000 }, viewport)).toBe(true);
        // 600px tall: scrolled to bottom -> true
        expect(isTailRowGenuinelyVisible({ top: -100, bottom: 500 }, viewport)).toBe(true);
        // 600px tall: only 10px sliver visible (< 80px) -> false
        expect(isTailRowGenuinelyVisible({ top: 490, bottom: 1090 }, viewport)).toBe(false);
    });

    it("rejects zero-height viewports and rows", () => {
        expect(isTailRowGenuinelyVisible({ top: 0, bottom: 40 }, { top: 0, bottom: 0 })).toBe(false);
        expect(isTailRowGenuinelyVisible({ top: 20, bottom: 20 }, viewport)).toBe(false);
    });
});

describe("findLastRenderedRemoteEventRow", () => {
    it("skips trailing dividers, spinners, and local echoes to find the last remote event row", () => {
        const scrollNode = document.createElement("div");
        scrollNode.innerHTML = `
            <ol class="mx_RoomView_MessageList">
                <li data-timeline-remote-event-id="$m1"></li>
                <li data-timeline-read-marker="true"></li>
                <li data-timeline-remote-event-id="$m2"></li>
                <li data-event-id="$local:1"></li>
                <li class="spinner"></li>
            </ol>
        `;
        const row = findLastRenderedRemoteEventRow(scrollNode);
        expect(row?.dataset.timelineRemoteEventId).toBe("$m2");
    });
});

describe("useTimelineAutoRead", () => {
    let container: HTMLDivElement;
    let wrapper: HTMLDivElement;
    let scrollNode: HTMLDivElement;
    let listNode: HTMLOListElement;
    let root: Root;
    let hasFocus = true;
    let viewportBounds: DOMRect;
    let rowBounds: Map<string, DOMRect>;
    let scrollPanelRef: RefObject<ScrollPanel | null>;
    let latestControls: {
        evaluateAutoRead: () => void;
        cancelAutoReadIfOutOfView: () => void;
    };

    function syncDomRows(events: TimelineEventData[], ownUserId = "@me:example.org") {
        listNode.innerHTML = "";
        for (const event of events) {
            const li = document.createElement("li");
            if (event.remote_event_id) {
                li.dataset.timelineRemoteEventId = event.remote_event_id;
                li.dataset.timelineFullyReadMarkerEvent = "true";
                if (event.sender_id !== ownUserId) {
                    li.dataset.timelineReadReceiptEvent = "true";
                }
            }
            li.getBoundingClientRect = () => {
                const id = li.dataset.timelineRemoteEventId;
                return (id && rowBounds.get(id)) || new DOMRect(0, 0, 400, 40);
            };
            listNode.append(li);
        }
    }

    function Harness(props: Omit<UseTimelineAutoReadOptions, "scrollPanelRef">) {
        latestControls = useTimelineAutoRead({
            ...props,
            scrollPanelRef,
        });
        return null;
    }

    beforeEach(() => {
        vi.useFakeTimers();
        hasFocus = true;
        setVisibilityState("visible");
        vi.spyOn(document, "hasFocus").mockImplementation(() => hasFocus);

        viewportBounds = new DOMRect(0, 0, 400, 300);
        rowBounds = new Map();

        wrapper = document.createElement("div");
        scrollNode = document.createElement("div");
        scrollNode.className = "mx_ScrollPanel";
        scrollNode.getBoundingClientRect = () => viewportBounds;
        listNode = document.createElement("ol");
        listNode.className = "mx_RoomView_MessageList";
        scrollNode.append(listNode);
        wrapper.append(scrollNode);

        container = document.createElement("div");
        document.body.append(wrapper, container);
        root = createRoot(container);
        scrollPanelRef = {
            current: {
                getScrollNode: () => scrollNode,
                isAtBottom: () => true,
            } as unknown as ScrollPanel,
        };
    });

    afterEach(async () => {
        await act(async () => {
            root.unmount();
        });
        wrapper.remove();
        container.remove();
        setVisibilityState("visible");
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    function buildProps(
        events: TimelineEventData[],
        overrides: Partial<Omit<UseTimelineAutoReadOptions, "scrollPanelRef">> = {},
    ): Omit<UseTimelineAutoReadOptions, "scrollPanelRef"> {
        const items: TimelineItemData[] = events.map(item);
        const eventById = new Map(
            events
                .filter((e): e is TimelineEventData & { remote_event_id: string } => Boolean(e.remote_event_id))
                .map((e) => [e.remote_event_id, e]),
        );
        return {
            enabled: true,
            isWindowFocused: true,
            onAutoRead: vi.fn(),
            onVisibleFullyReadChange: vi.fn(),
            scopeKey: "client:!room:example.org:live",
            eventById,
            items,
            eventsLength: events.length,
            showStateEvents: true,
            ...overrides,
        };
    }

    it("waits for the 350ms dwell before dispatching readReceiptEventId with fullyReadEventId: null", async () => {
        const m1 = textEvent({ id: "$m1", senderId: "@alice:example.org" });
        const m2 = textEvent({ id: "$m2", senderId: "@alice:example.org" });
        rowBounds.set("$m1", new DOMRect(0, 20, 400, 40));
        rowBounds.set("$m2", new DOMRect(0, 80, 400, 40));
        syncDomRows([m1, m2]);

        const onAutoRead = vi.fn();
        const onVisibleFullyReadChange = vi.fn();
        await act(async () => {
            root.render(<Harness {...buildProps([m1, m2], { onAutoRead, onVisibleFullyReadChange })} />);
        });

        await act(async () => {
            vi.advanceTimersByTime(TIMELINE_AUTO_READ_DWELL_MS - 1);
        });
        expect(onAutoRead).not.toHaveBeenCalled();

        await act(async () => {
            vi.advanceTimersByTime(1);
        });
        expect(onAutoRead).toHaveBeenCalledTimes(1);
        expect(onAutoRead).toHaveBeenCalledWith({
            fullyReadEventId: null,
            readReceiptEventId: "$m2",
        });
        expect(onVisibleFullyReadChange).toHaveBeenCalledWith("$m2");
    });

    it("does not reset an already-running dwell timer when another live message appends at the tail", async () => {
        const m1 = textEvent({ id: "$m1", senderId: "@alice:example.org" });
        const m2 = textEvent({ id: "$m2", senderId: "@alice:example.org" });
        rowBounds.set("$m1", new DOMRect(0, 20, 400, 40));
        rowBounds.set("$m2", new DOMRect(0, 80, 400, 40));
        syncDomRows([m1]);

        const onAutoRead = vi.fn();
        await act(async () => {
            root.render(<Harness {...buildProps([m1], { onAutoRead })} />);
        });

        await act(async () => {
            vi.advanceTimersByTime(150);
        });
        expect(onAutoRead).not.toHaveBeenCalled();

        // New live message arrives at t=150ms while already sitting at the tail.
        syncDomRows([m1, m2]);
        await act(async () => {
            root.render(<Harness {...buildProps([m1, m2], { onAutoRead })} />);
        });

        // Fires at original t=350ms (200ms later), NOT reset to t=500ms, reading fresh $m2!
        await act(async () => {
            vi.advanceTimersByTime(200);
        });
        expect(onAutoRead).toHaveBeenCalledTimes(1);
        expect(onAutoRead).toHaveBeenCalledWith({
            fullyReadEventId: null,
            readReceiptEventId: "$m2",
        });
    });

    it("cancels immediately on blur, visibility hide, scope change, scroll away, and unmount", async () => {
        const m1 = textEvent({ id: "$m1", senderId: "@alice:example.org" });
        rowBounds.set("$m1", new DOMRect(0, 20, 400, 40));
        syncDomRows([m1]);

        const onAutoRead = vi.fn();
        const props = buildProps([m1], { onAutoRead });

        // 1. Window blur before 350ms
        await act(async () => { root.render(<Harness {...props} />); });
        await act(async () => { vi.advanceTimersByTime(200); });
        hasFocus = false;
        await act(async () => { window.dispatchEvent(new Event("blur")); });
        await act(async () => { vi.advanceTimersByTime(500); });
        expect(onAutoRead).not.toHaveBeenCalled();

        // Restore focus -> fires after 350ms
        hasFocus = true;
        await act(async () => { window.dispatchEvent(new Event("focus")); });
        await act(async () => { vi.advanceTimersByTime(TIMELINE_AUTO_READ_DWELL_MS); });
        expect(onAutoRead).toHaveBeenCalledTimes(1);

        // 2. Visibility hide before 350ms (new scope)
        onAutoRead.mockClear();
        const props2 = buildProps([m1], { onAutoRead, scopeKey: "scope-2" });
        await act(async () => { root.render(<Harness {...props2} />); });
        await act(async () => { vi.advanceTimersByTime(200); });
        setVisibilityState("hidden");
        await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
        await act(async () => { vi.advanceTimersByTime(500); });
        expect(onAutoRead).not.toHaveBeenCalled();
        setVisibilityState("visible");

        // 3. Scope switch before 350ms (rapid room switch)
        const props3 = buildProps([m1], { onAutoRead, scopeKey: "scope-3" });
        await act(async () => { root.render(<Harness {...props3} />); });
        await act(async () => { vi.advanceTimersByTime(100); });
        await act(async () => { root.render(<Harness {...props3} scopeKey="scope-4" enabled={false} />); });
        await act(async () => { vi.advanceTimersByTime(500); });
        expect(onAutoRead).not.toHaveBeenCalled();

        // 4. Scroll away before 350ms
        const props5 = buildProps([m1], { onAutoRead, scopeKey: "scope-5" });
        await act(async () => { root.render(<Harness {...props5} />); });
        await act(async () => { vi.advanceTimersByTime(200); });
        rowBounds.set("$m1", new DOMRect(0, 500, 400, 40));
        await act(async () => { latestControls.cancelAutoReadIfOutOfView(); });
        // Even if row moves back before original timer would have fired, timer was cancelled!
        rowBounds.set("$m1", new DOMRect(0, 20, 400, 40));
        await act(async () => { vi.advanceTimersByTime(200); });
        expect(onAutoRead).not.toHaveBeenCalled();
    });

    it("rejects 1px slivers and post-paint layout shifts pushing the tail out of view before 350ms", async () => {
        const m1 = textEvent({ id: "$m1", senderId: "@alice:example.org" });
        const m2 = textEvent({ id: "$m2", senderId: "@alice:example.org" });
        rowBounds.set("$m1", new DOMRect(0, 20, 400, 40));
        // 1px sliver at bottom of [0..300] viewport
        rowBounds.set("$m2", new DOMRect(0, 299, 400, 40));
        syncDomRows([m1, m2]);

        const onAutoRead = vi.fn();
        await act(async () => {
            root.render(<Harness {...buildProps([m1, m2], { onAutoRead })} />);
        });
        await act(async () => {
            vi.advanceTimersByTime(500);
        });
        expect(onAutoRead).not.toHaveBeenCalled();

        // Now move $m2 genuinely into view, arm timer, then simulate a post-paint
        // image/embed layout shift pushing $m2 out of view at t=200ms WITHOUT re-rendering.
        rowBounds.set("$m2", new DOMRect(0, 200, 400, 40));
        await act(async () => { latestControls.evaluateAutoRead(); });
        await act(async () => { vi.advanceTimersByTime(200); });

        // Post-paint shift moves $m2 below viewport (to y=350) right before dwell expires!
        rowBounds.set("$m2", new DOMRect(0, 350, 400, 40));
        await act(async () => { vi.advanceTimersByTime(200); });
        expect(onAutoRead).not.toHaveBeenCalled();
    });

    it("blocks while obscured by [inert] or [aria-hidden='true'] and fires 350ms after clearing", async () => {
        const m1 = textEvent({ id: "$m1", senderId: "@alice:example.org" });
        rowBounds.set("$m1", new DOMRect(0, 20, 400, 40));
        syncDomRows([m1]);
        wrapper.setAttribute("inert", "");

        const onAutoRead = vi.fn();
        await act(async () => {
            root.render(<Harness {...buildProps([m1], { onAutoRead })} />);
        });
        await act(async () => { vi.advanceTimersByTime(500); });
        expect(onAutoRead).not.toHaveBeenCalled();

        wrapper.removeAttribute("inert");
        wrapper.setAttribute("aria-hidden", "true");
        await act(async () => { latestControls.evaluateAutoRead(); });
        await act(async () => { vi.advanceTimersByTime(500); });
        expect(onAutoRead).not.toHaveBeenCalled();

        // Removing inert/aria-hidden wakes auto-read automatically via ancestor MutationObserver
        // without needing any React re-render or manual evaluateAutoRead() call.
        wrapper.removeAttribute("aria-hidden");
        await act(async () => { await Promise.resolve(); });
        await act(async () => { vi.advanceTimersByTime(TIMELINE_AUTO_READ_DWELL_MS); });
        expect(onAutoRead).toHaveBeenCalledTimes(1);
        expect(onAutoRead).toHaveBeenCalledWith({
            fullyReadEventId: null,
            readReceiptEventId: "$m1",
        });
    });

    it("skips UTD Encrypted events until decrypted and automatically reads once decrypted", async () => {
        const utd = encryptedEvent("$utd");
        rowBounds.set("$utd", new DOMRect(0, 20, 400, 40));
        syncDomRows([utd]);

        const onAutoRead = vi.fn();
        await act(async () => {
            root.render(<Harness {...buildProps([utd], { onAutoRead })} />);
        });
        await act(async () => { vi.advanceTimersByTime(500); });
        expect(onAutoRead).not.toHaveBeenCalled();

        // In-place decryption replaces event content with Text
        const decrypted = textEvent({ id: "$utd", senderId: "@alice:example.org" });
        syncDomRows([decrypted]);
        await act(async () => {
            root.render(<Harness {...buildProps([decrypted], { onAutoRead })} />);
        });
        await act(async () => { vi.advanceTimersByTime(TIMELINE_AUTO_READ_DWELL_MS); });
        expect(onAutoRead).toHaveBeenCalledTimes(1);
        expect(onAutoRead).toHaveBeenCalledWith({
            fullyReadEventId: null,
            readReceiptEventId: "$utd",
        });
    });

    it("honors confirmedThreadReadIds and never emits fullyReadEventId in thread mode", async () => {
        const rootMsg = textEvent({ id: "$root", senderId: "@alice:example.org" });
        const confirmedReply = { ...textEvent({ id: "$reply1", senderId: "@bob:example.org" }), thread_root_event_id: "$root" };
        const unconfirmedReply = { ...textEvent({ id: "$reply2", senderId: "@carol:example.org" }), thread_root_event_id: "$root" };
        rowBounds.set("$root", new DOMRect(0, 20, 400, 40));
        rowBounds.set("$reply1", new DOMRect(0, 80, 400, 40));
        rowBounds.set("$reply2", new DOMRect(0, 140, 400, 40));
        syncDomRows([rootMsg, confirmedReply, unconfirmedReply]);

        const onAutoRead = vi.fn();
        const onVisibleFullyReadChange = vi.fn();
        await act(async () => {
            root.render(
                <Harness
                    {...buildProps([rootMsg, confirmedReply, unconfirmedReply], {
                        onAutoRead,
                        onVisibleFullyReadChange,
                        threadRootId: "$root",
                        confirmedThreadReadIds: new Set(["$root", "$reply1"]),
                    })}
                />,
            );
        });
        await act(async () => { vi.advanceTimersByTime(TIMELINE_AUTO_READ_DWELL_MS); });
        expect(onAutoRead).toHaveBeenCalledTimes(1);
        expect(onAutoRead).toHaveBeenCalledWith({
            fullyReadEventId: null,
            readReceiptEventId: "$reply1",
        });
        expect(onVisibleFullyReadChange).not.toHaveBeenCalled();
    });

    it("clears dispatched state after a transient failure so the next wake-up retries without tight looping", async () => {
        const m1 = textEvent({ id: "$m1", senderId: "@alice:example.org" });
        rowBounds.set("$m1", new DOMRect(0, 20, 400, 40));
        syncDomRows([m1]);

        const onAutoRead = vi.fn()
            .mockResolvedValueOnce(false)
            .mockRejectedValueOnce(new Error("offline"))
            .mockResolvedValueOnce(true);

        await act(async () => {
            root.render(<Harness {...buildProps([m1], { onAutoRead })} />);
        });

        // First dwell fires and resolves false (transient failure).
        await act(async () => {
            await vi.advanceTimersByTimeAsync(TIMELINE_AUTO_READ_DWELL_MS);
            await Promise.resolve();
        });
        expect(onAutoRead).toHaveBeenCalledTimes(1);

        // Must NOT tight-loop retry without a new wake-up event.
        await act(async () => {
            await vi.advanceTimersByTimeAsync(2_000);
        });
        expect(onAutoRead).toHaveBeenCalledTimes(1);

        // Refocusing wakes auto-read and retries after 350ms (second attempt rejects).
        await act(async () => {
            window.dispatchEvent(new Event("focus"));
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(TIMELINE_AUTO_READ_DWELL_MS);
            await Promise.resolve();
        });
        expect(onAutoRead).toHaveBeenCalledTimes(2);

        // Next viewport wake-up retries after 350ms and succeeds (resolves true).
        await act(async () => {
            latestControls.evaluateAutoRead();
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(TIMELINE_AUTO_READ_DWELL_MS);
            await Promise.resolve();
        });
        expect(onAutoRead).toHaveBeenCalledTimes(3);

        // Once succeeded, subsequent wake-ups do not re-dispatch $m1.
        await act(async () => {
            window.dispatchEvent(new Event("focus"));
            await vi.advanceTimersByTimeAsync(1_000);
        });
        expect(onAutoRead).toHaveBeenCalledTimes(3);
    });

    it("ignores a late failure from a retired scope so it cannot clear the new scope's dispatched state", async () => {
        const m1 = textEvent({ id: "$m1", senderId: "@alice:example.org" });
        rowBounds.set("$m1", new DOMRect(0, 20, 400, 40));
        syncDomRows([m1]);

        let resolveOld!: (ok: boolean) => void;
        const onAutoRead = vi.fn()
            .mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolveOld = resolve; }))
            .mockResolvedValueOnce(true);

        await act(async () => {
            root.render(<Harness {...buildProps([m1], { onAutoRead, scopeKey: "scope-old" })} />);
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(TIMELINE_AUTO_READ_DWELL_MS);
        });
        expect(onAutoRead).toHaveBeenCalledTimes(1);

        // Switch to new scope and dispatch $m1 successfully there.
        await act(async () => {
            root.render(<Harness {...buildProps([m1], { onAutoRead, scopeKey: "scope-new" })} />);
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(TIMELINE_AUTO_READ_DWELL_MS);
            await Promise.resolve();
        });
        expect(onAutoRead).toHaveBeenCalledTimes(2);

        // Late failure from scope-old resolves false -> must NOT clear scope-new's dispatched state.
        await act(async () => {
            resolveOld(false);
            await Promise.resolve();
        });
        await act(async () => {
            window.dispatchEvent(new Event("focus"));
            await vi.advanceTimersByTimeAsync(TIMELINE_AUTO_READ_DWELL_MS);
        });
        expect(onAutoRead).toHaveBeenCalledTimes(2);
    });
});
