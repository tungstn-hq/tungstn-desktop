// @vitest-environment happy-dom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UserInfoPopoverProvider } from "@/features/user-info-popover";
import { TimelinePanel, type TimelinePanelProps, type TimelinePanelHandle } from "./timeline-panel";
import { dateDivider, item, textEvent } from "./message-panel-test-utils";
import { ScrollPanelScrollStateController } from "./scroll-panel-scroll-state";
import { ScrollPanel } from "./scroll-panel";
import { setAppLanguage } from "@/i18n";
import { ROOM_SWITCH_MARK_PREFIX, resetRoomSwitchPerformanceForTests } from "@/core/performance/room-switch-performance";
import { useTimelineReadMarker } from "./use-timeline-read-marker";

function embeddedReplyEvent(event: ReturnType<typeof textEvent>) {
    return {
        sender_id: event.sender_id,
        sender_name: event.sender_name,
        sender_avatar_url: event.sender_avatar_url,
        timestamp: event.timestamp,
        content: event.content,
        is_edited: event.is_edited,
        is_redacted: event.is_redacted,
    };
}

interface TimelinePanelFixture {
    container: HTMLDivElement;
    root: Root;
}

function createTimelinePanelFixture(): TimelinePanelFixture {
    const container = document.createElement("div");
    document.body.appendChild(container);
    return {
        container,
        root: createRoot(container),
    };
}

async function cleanupTimelinePanelFixture({ container, root }: TimelinePanelFixture): Promise<void> {
    await act(async () => {
        root.unmount();
    });
    container.remove();
}

function panelProps(overrides: Partial<TimelinePanelProps> = {}): TimelinePanelProps {
    const event = textEvent({ id: "$event" });

    return {
        autoplayGifs: false,
        canRedactOthers: false,
        clientId: "client-1",
        collapseImagesByDefault: false,
        emojiEntries: [],
        emoticonMap: new Map(),
        eventById: new Map([[event.remote_event_id!, event]]),
        events: [event],
        fetchReplyDetails: vi.fn().mockResolvedValue(undefined),
        focusedEventId: null,
        hitEnd: true,
        hitStart: true,
        isLiveTimeline: true,
        presentationPending: false,
        isViewingHistory: false,
        items: [item(event)],
        readMarker: null,
        onBeginEdit: vi.fn(),
        onJumpToPresent: vi.fn(),
        onRedact: vi.fn(),
        onReply: vi.fn(),
        onToggleReaction: vi.fn(),
        paginateBackward: vi.fn().mockResolvedValue(undefined),
        paginateForward: vi.fn().mockResolvedValue(undefined),
        previewMedia: false,
        previewUrls: false,
        roomId: "!room:example.com",
        showStateEvents: false,
        unpaginateAroundScrollToken: vi.fn(),
        viewKey: "view-1",
        ...overrides,
    };
}

function renderPanel(fixture: TimelinePanelFixture, props: TimelinePanelProps): void {
    act(() => {
        fixture.root.render(
            <UserInfoPopoverProvider>
                <TimelinePanel {...props} />
            </UserInfoPopoverProvider>,
        );
    });
}

describe("TimelinePanel unread divider", () => {
    let fixture: TimelinePanelFixture;

    afterEach(async () => {
        if (fixture) await cleanupTimelinePanelFixture(fixture);
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it("keeps a visible divider through focused reading and clears it when a message is sent", async () => {
        vi.useFakeTimers();
        vi.stubGlobal("IntersectionObserver", class {
            constructor(private callback: IntersectionObserverCallback) {}
            observe(target: Element) {
                this.callback([{ target, isIntersecting: true, intersectionRatio: 1 } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
            }
            unobserve() {}
            disconnect() {}
        });
        fixture = createTimelinePanelFixture();
        let dismiss!: () => void;
        function Visit({ props }: { props: TimelinePanelProps }) {
            const { readMarker, dismissReadMarker } = useTimelineReadMarker({
                clientId: props.clientId, roomId: props.roomId, items: props.items, ready: true, isWindowFocused: true,
            });
            dismiss = dismissReadMarker;
            return <UserInfoPopoverProvider><TimelinePanel {...props} readMarker={readMarker} /></UserInfoPopoverProvider>;
        }
        const read = textEvent({ id: "$read" });
        const unread = textEvent({ id: "$unread" });
        const props = panelProps({
            events: [read, unread],
            eventById: new Map([["$read", read], ["$unread", unread]]),
            items: [item(read), { type: "ReadMarker", timeline_item_id: "marker" }, item(unread)],
        });
        act(() => fixture.root.render(<Visit props={props} />));
        const divider = fixture.container.querySelector('[data-timeline-read-marker="true"]');
        expect(divider).not.toBeNull();
        expect(divider?.querySelector('[role="separator"]')?.className).not.toContain("gap-x-2");
        // The frozen divider must not become a stale SDK pagination anchor.
        expect(divider?.hasAttribute("data-scroll-tokens")).toBe(false);
        await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
        expect(fixture.container.contains(divider)).toBe(true);

        act(() => fixture.root.render(<Visit props={{ ...props, items: [item(read), item(unread)] }} />));
        expect(fixture.container.contains(divider)).toBe(true);
        expect(divider?.nextElementSibling?.getAttribute("data-timeline-event-id")).toBe("$unread");
        act(() => dismiss());
        expect(fixture.container.querySelector('[data-timeline-read-marker="true"]')).toBeNull();
    });

    it("retains the same date row and SDK scroll token after sending dismisses a combined marker", () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(2026, 10, 25, 14));
        fixture = createTimelinePanelFixture();
        const unread = textEvent({ id: "$unread", timestamp: Date.now() });
        const marker = { type: "ReadMarker", timeline_item_id: "marker" } as const;
        const props = panelProps({
            events: [unread], items: [dateDivider("date-token", unread.timestamp), marker, item(unread)],
            readMarker: { item: marker, previousEventId: null, nextEventId: "$unread" },
        });
        renderPanel(fixture, props);
        const date = fixture.container.querySelector('[data-scroll-tokens="date-token"]');
        const separator = date?.querySelector('[role="separator"]');
        expect(fixture.container.querySelectorAll('[role="separator"]')).toHaveLength(1);
        expect(date?.getAttribute("data-timeline-read-marker")).toBe("true");
        expect(date?.textContent).toBe("TodayNEW");
        expect(separator?.className).toContain("gap-x-2");
        expect(separator?.getAttribute("aria-label")).toBe("New messages, November 25, 2026");
        expect(separator?.querySelector("[title]")?.getAttribute("title")).toBe("November 25, 2026");
        expect(date?.nextElementSibling?.getAttribute("data-timeline-event-id")).toBe("$unread");

        renderPanel(fixture, { ...props, readMarker: null });
        expect(fixture.container.querySelector('[data-scroll-tokens="date-token"]')).toBe(date);
        expect(date?.hasAttribute("data-timeline-read-marker")).toBe(false);
        expect(separator?.getAttribute("aria-label")).toBe("November 25, 2026");
        expect(date?.textContent).toBe("Today");
    });

    it("updates every local date label at midnight, including the 6-to-7-day cutoff", async () => {
        vi.useFakeTimers();
        // European summer time ends on October 25. Run with TZ=Europe/Amsterdam
        // to cover a 25-hour day as well as ordinary midnights.
        vi.setSystemTime(new Date(2026, 9, 28, 23, 59, 59, 900));
        fixture = createTimelinePanelFixture();
        const events = [22, 23, 26, 27, 28].map(day =>
            textEvent({ id: String(day), timestamp: new Date(2026, 9, day, 12).getTime() }));
        const props = panelProps({ events, items: events.map(item) });
        const labels = () => Array.from(fixture.container.querySelectorAll('[role="separator"]'), el => el.textContent);
        renderPanel(fixture, props);
        expect(labels()).toEqual(["Thursday", "Friday", "Monday", "Yesterday", "Today"]);
        await act(async () => { await vi.advanceTimersByTimeAsync(100); });
        expect(labels()).toEqual(["October 22, 2026", "Friday", "Monday", "Tuesday", "Yesterday"]);
        try {
            await act(async () => { await setAppLanguage("nl"); });
            expect(labels()).toEqual(["22 oktober 2026", "vrijdag", "maandag", "dinsdag", "Gisteren"]);
        } finally {
            await act(async () => { await setAppLanguage("en"); });
        }
    });
});

function installFrameHarness() {
    const frameCallbacks = new Map<number, FrameRequestCallback>();
    let nextFrameId = 0;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
        const frameId = ++nextFrameId;
        frameCallbacks.set(frameId, callback);
        return frameId;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((frameId) => {
        frameCallbacks.delete(frameId);
    });

    return {
        async flushWork(iterations = 1) {
            for (let index = 0; index < iterations; index += 1) {
                await act(async () => {
                    await Promise.resolve();
                    const callbacks = Array.from(frameCallbacks.values());
                    frameCallbacks.clear();
                    for (const callback of callbacks) callback(0);
                    await vi.advanceTimersByTimeAsync(1);
                });
            }
        },
    };
}

function findReplyPreview(container: HTMLElement, title: string): HTMLButtonElement {
    const preview = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.title === title);
    expect(preview).not.toBeUndefined();
    return preview!;
}

describe("TimelinePanel reply navigation", () => {
    let fixture: TimelinePanelFixture;

    afterEach(async () => {
        if (fixture) {
            await cleanupTimelinePanelFixture(fixture);
        }
    });

    it("renders SDK-owned reply details and requests focus when the target is not mounted", async () => {
        fixture = createTimelinePanelFixture();
        const target = textEvent({
            id: "$target",
            senderId: "@bob:example.com",
            senderName: "Bob",
        });
        const reply = textEvent({
            id: "$reply",
            replyToEventId: "$target",
            replyDetails: { state: "Ready", event: embeddedReplyEvent(target) },
        });
        const onRequestEventFocus = vi.fn();

        renderPanel(fixture, panelProps({
            eventById: new Map([[reply.remote_event_id!, reply]]),
            events: [reply],
            items: [item(reply)],
            onRequestEventFocus,
        }));

        await act(async () => {
            findReplyPreview(fixture.container, "Bob: $target")
                .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        });

        expect(onRequestEventFocus).toHaveBeenCalledWith("$target");
    });

    it("uses local scrolling when the reply target is already mounted", async () => {
        fixture = createTimelinePanelFixture();
        const target = textEvent({
            id: "$target",
            senderId: "@bob:example.com",
            senderName: "Bob",
        });
        const reply = textEvent({ id: "$reply", replyToEventId: "$target" });
        const onRequestEventFocus = vi.fn();

        renderPanel(fixture, panelProps({
            eventById: new Map([[target.remote_event_id!, target], [reply.remote_event_id!, reply]]),
            events: [target, reply],
            items: [item(target), item(reply)],
            onRequestEventFocus,
        }));

        await act(async () => {
            findReplyPreview(fixture.container, "Bob: $target")
                .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        });

        expect(onRequestEventFocus).not.toHaveBeenCalled();
    });
});

describe("TimelinePanel destination placement", () => {
    let fixture: TimelinePanelFixture;

    afterEach(async () => {
        if (fixture) {
            await cleanupTimelinePanelFixture(fixture);
        }
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it("keeps a parked row aligned when its replacement expands inside the same list", async () => {
        vi.useFakeTimers();
        const observed = new Set<Element>();
        let notifyResize: (entries: { target: Element }[]) => void;
        vi.stubGlobal("ResizeObserver", class {
            constructor(callback: typeof notifyResize) { notifyResize = callback; }
            observe(element: Element) { observed.add(element); }
            unobserve(element: Element) { observed.delete(element); }
            disconnect() { observed.clear(); }
        });
        fixture = createTimelinePanelFixture();
        const frames = installFrameHarness();
        const ref = createRef<ScrollPanel>();
        const render = (key: string) => act(() => fixture.root.render(
            <ScrollPanel ref={ref} startAtBottom={false} fillEnabled={false}>
                <li data-scroll-tokens="$first" /><li key={key} data-scroll-tokens="$saved" /><li data-scroll-tokens="$last" />
            </ScrollPanel>));
        render("encrypted");
        const viewport = ref.current!.getScrollNode()!;
        Object.defineProperties(viewport, { clientHeight: { value: 300 }, scrollHeight: { value: 800 } });
        let rowTop = 240;
        vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
            return new DOMRect(0, this.dataset.scrollTokens === "$saved" ? rowTop - viewport.scrollTop : 0, 720, 60);
        });
        expect(ref.current!.restoreViewportAnchor("$saved", -14, "parked")).toBe(true);
        const old = viewport.querySelector('[data-scroll-tokens="$saved"]')!;
        render("decrypted");
        await frames.flushWork(3);
        const replacement = viewport.querySelector('[data-scroll-tokens="$saved"]')!;
        expect(replacement).not.toBe(old);
        expect(observed.has(old)).toBe(false);
        expect(observed.has(replacement)).toBe(true);
        rowTop -= 45;
        act(() => notifyResize([{ target: replacement }]));
        expect(replacement.getBoundingClientRect().top).toBe(-14);
    });

    it("keeps the saved history offset through later row and viewport layout until the reader scrolls", async () => {
        vi.useFakeTimers();
        fixture = createTimelinePanelFixture();
        const frames = installFrameHarness();
        const ref = createRef<TimelinePanelHandle>();
        await act(async () => fixture.root.render(<UserInfoPopoverProvider>
            <TimelinePanel ref={ref} {...panelProps({ isLiveTimeline: false, isViewingHistory: true, readOnly: true })} />
        </UserInfoPopoverProvider>));
        await frames.flushWork(4);
        const viewport = fixture.container.querySelector<HTMLElement>(".mx_ScrollPanel")!;
        const row = viewport.querySelector<HTMLElement>('[data-timeline-remote-event-id="$event"]')!;
        const list = viewport.querySelector("ol")!;
        let rowTop = 310;
        let viewportTop = 60;
        Object.defineProperties(viewport, { clientHeight: { value: 580 }, scrollHeight: { value: 1800 } });
        Object.defineProperty(row, "offsetTop", { get: () => Math.round(rowTop) });
        vi.spyOn(viewport, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, viewportTop, 720, 580));
        vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => new DOMRect(0,
            viewportTop + rowTop + (parseFloat(list.style.top) || 0) - viewport.scrollTop, 720, 42));
        const offset = () => row.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
        const parked = -30.5;
        act(() => { expect(ref.current!.scrollToEvent("$event", { viewportOffset: parked })).toBe(true); });
        expect(Math.abs(offset() - parked)).toBeLessThanOrEqual(1);

        // Decryption expands an earlier row and the room header moves the viewport.
        rowTop += 110.75;
        viewportTop += 48;
        window.dispatchEvent(new Event("resize"));
        await frames.flushWork(4);
        expect(Math.abs(offset() - parked)).toBeLessThanOrEqual(1);

        viewport.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -24 }));
        viewport.scrollTop -= 24;
        viewport.dispatchEvent(new Event("scroll"));
        const chosen = offset();
        await frames.flushWork(4);
        window.dispatchEvent(new Event("resize"));
        await frames.flushWork(4);
        expect(Math.abs(offset() - chosen)).toBeLessThanOrEqual(1);
    });

    it.each([true, false])("restores a near-tail reading position within the loaded messages (live=%s)", async (live) => {
        vi.useFakeTimers();
        fixture = createTimelinePanelFixture();
        const frames = installFrameHarness();
        const ref = createRef<TimelinePanelHandle>();
        const saved = textEvent({ id: "$saved" });
        const newer = textEvent({ id: "$newer" });
        const props = panelProps({ events: [saved, newer], items: [item(saved), item(newer)],
            isLiveTimeline: live, isViewingHistory: !live, hitEnd: live, positionBlocked: true });
        const render = (blocked: boolean) => act(() => fixture.root.render(<UserInfoPopoverProvider>
            <TimelinePanel ref={ref} {...props} positionBlocked={blocked} />
        </UserInfoPopoverProvider>));
        render(true);
        await frames.flushWork(5);
        const viewport = fixture.container.querySelector<HTMLElement>(".mx_ScrollPanel")!;
        const list = viewport.querySelector("ol")!;
        const row = viewport.querySelector<HTMLElement>('[data-timeline-remote-event-id="$saved"]')!;
        let height = 1600;
        let scrollTop = 0;
        Object.defineProperties(viewport, {
            clientHeight: { value: 600 },
            scrollHeight: { get: () => height + (parseFloat(list.style.marginBottom) || 0) },
            scrollTop: { get: () => scrollTop, set: (value: number) => {
                scrollTop = Math.max(0, Math.min(viewport.scrollHeight - 600, Math.round(value)));
            } },
        });
        vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 600));
        vi.spyOn(row, "getBoundingClientRect").mockImplementation(() =>
            new DOMRect(0, 1500 + (parseFloat(list.style.top) || 0) - scrollTop, 800, 40));
        const place = () => ref.current!.scrollToEvent("$saved", { viewportOffset: 12 });
        act(() => { expect(place()).toBe(true); });
        expect(list.style.marginBottom).toBe("");
        expect(scrollTop).toBe(1000);
        render(false);
        await frames.flushWork(8);
        if (live) {
            expect(ref.current!.captureReadingPosition!()).toMatchObject({ eventId: "$newer", mode: "latest" });
        } else {
            // The end of a focused window is provisional. A forward page now fills the viewport.
            expect(ref.current!.captureReadingPosition!()).toBeUndefined();
            expect(ref.current!.getViewportAnchor!()).toEqual({ eventId: "$saved", viewportOffset: 500 });
            height += 1000;
            window.dispatchEvent(new Event("resize"));
            await frames.flushWork(4);
            expect(row.getBoundingClientRect().top).toBe(12);
            expect(list.style.marginBottom).toBe("");
            expect(ref.current!.captureReadingPosition!()).toMatchObject({ eventId: "$saved", viewportOffset: 12, mode: "history" });
        }
    });

    it("moves a parked thread anchor to the mounted original and releases its spacer if the thread disappears", async () => {
        vi.useFakeTimers();
        fixture = createTimelinePanelFixture();
        const frames = installFrameHarness();
        const ref = createRef<ScrollPanel>();
        const render = (id: string, thread = true) => act(() => fixture.root.render(
            <ScrollPanel ref={ref} startAtBottom={false} fillEnabled={false}>
                <li key={id} data-scroll-tokens={id} data-timeline-remote-event-id={id}
                    data-timeline-thread-root-id={thread ? "$root" : undefined} />
            </ScrollPanel>));
        render("$reply");
        await frames.flushWork(3);
        const viewport = ref.current!.getScrollNode()!;
        const list = viewport.querySelector("ol")!;
        Object.defineProperties(viewport, {
            clientHeight: { value: 600 }, scrollHeight: { get: () => 600 + (parseInt(list.style.marginBottom) || 0) },
        });
        vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
            return this === viewport ? new DOMRect(0, 0, 800, 600) : new DOMRect(0, 550 - viewport.scrollTop, 800, 50);
        });
        expect(ref.current!.restoreViewportAnchor("$reply", 12, "parked")).toBe(true);
        expect(parseInt(list.style.marginBottom)).toBeGreaterThan(0);
        render("$root");
        await frames.flushWork(3);
        expect(ref.current!.getScrollState().viewportAnchor).toMatchObject({ eventId: "$root", viewportOffset: 12 });
        render("$ordinary", false);
        await frames.flushWork(3);
        expect(ref.current!.getScrollState().viewportAnchor).toBeUndefined();
        expect(list.style.marginBottom).toBe("");
    });

    it("keeps a parked row at its exact offset when a short room grows at scrollTop zero", async () => {
        vi.useFakeTimers();
        fixture = createTimelinePanelFixture();
        const frames = installFrameHarness();
        const ref = createRef<TimelinePanelHandle>();
        const render = (suspended: boolean, id: string) => {
            const event = { ...textEvent({ id }), thread_root_event_id: "$root" };
            const props = panelProps({ isLiveTimeline: false, suspendRoomScroll: suspended, events: [event], items: [item(event)] });
            act(() => fixture.root.render(<UserInfoPopoverProvider><TimelinePanel ref={ref} {...props} /></UserInfoPopoverProvider>));
        };
        render(true, "$event");
        const viewport = fixture.container.querySelector<HTMLElement>(".mx_ScrollPanel")!;
        const list = viewport.querySelector<HTMLOListElement>("ol")!;
        const row = list.querySelector<HTMLElement>('[data-timeline-remote-event-id="$event"]')!;
        const px = (value: string) => Number.parseFloat(value) || 0;
        let rowTop = 561.5;
        let scrollTop = 0;
        Object.defineProperties(viewport, {
            clientHeight: { value: 639 },
            scrollHeight: { get: () => 639 + Math.round(px(list.style.marginTop) + px(list.style.marginBottom)) },
            scrollTop: {
                get: () => scrollTop,
                set: (value: number) => { scrollTop = Math.max(0, Math.min(viewport.scrollHeight - 639, Math.round(value))); },
            },
        });
        vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
            return this === viewport ? new DOMRect(0, 0, 800, 639)
                : new DOMRect(0, rowTop + px(list.style.marginTop) + px(list.style.top) - scrollTop, 800, 30.75);
        });
        const anchor = ref.current!.getViewportAnchor!()!;
        expect(anchor).toEqual({ eventId: "$event", viewportOffset: 561.5 });

        rowTop -= 30.75;
        expect(ref.current!.restoreViewportAnchor!(anchor, "parked")).toBe(true);
        expect(row.getBoundingClientRect().top).toBe(anchor.viewportOffset);
        ref.current!.restoreViewportAnchor!(anchor, "parked");
        expect(row.getBoundingClientRect().top).toBe(anchor.viewportOffset);

        // The same coordinates as a durable record use the reachable start of the list.
        expect(ref.current!.restoreViewportAnchor!(anchor)).toBe(true);
        expect(list.style.marginTop).toBe("");
        expect(ref.current!.getViewportAnchor!()).toEqual({ eventId: "$event", viewportOffset: rowTop });

        ref.current!.restoreViewportAnchor!(anchor, "parked");
        act(() => ref.current!.scrollToBottom());
        expect(list.style.marginTop).toBe("");
        expect(row.getBoundingClientRect().top).toBe(rowTop);

        // The original room row can be replaced while the thread owns the viewport.
        ref.current!.restoreViewportAnchor!(anchor, "parked");
        render(true, "$root");
        await frames.flushWork(3);
        expect(ref.current!.getViewportAnchor!()?.eventId).toBe("$root");
        render(false, "$root");
        expect(ref.current!.restoreViewportAnchor!(anchor)).toBe(false);
        expect(list.style.marginTop).toBe("");
    });

    it("reveals retained messages when a new presentation reuses the same viewport", async () => {
        vi.useFakeTimers();
        fixture = createTimelinePanelFixture();
        const frames = installFrameHarness();
        const props = panelProps({ presentationGeneration: 1 });
        renderPanel(fixture, props);
        await frames.flushWork(8);
        const content = fixture.container.querySelector<HTMLElement>("[data-timeline-content-layer]")!;
        const viewport = fixture.container.querySelector(".mx_ScrollPanel");
        expect(content.hasAttribute("inert")).toBe(false);

        renderPanel(fixture, { ...props, presentationGeneration: 3 });
        await frames.flushWork(8);
        expect(fixture.container.querySelector(".mx_ScrollPanel")).toBe(viewport);
        expect(content.hasAttribute("inert")).toBe(false);
        expect(content.querySelector('[data-timeline-remote-event-id="$event"]')).toBeTruthy();
    });

    it("pins an SDK live timeline synchronously on frame 1 and runs a non-blocking follow-up frame", async () => {
        vi.useFakeTimers();
        fixture = createTimelinePanelFixture();
        const frames = installFrameHarness();
        const reconcile = vi.spyOn(ScrollPanel.prototype, "reconcileHeightAndAnchorSync");
        const scrollToBottom = vi.spyOn(ScrollPanelScrollStateController.prototype, "scrollToBottom");

        renderPanel(fixture, panelProps({
            isViewingHistory: false,
            presentationPending: true,
            presentationGeneration: 4,
            viewKey: "!room:example.com:live",
        }));

        const presentation = () => fixture.container.querySelector<HTMLElement>(
            "[data-timeline-presentation-count]",
        );
        const contentLayer = () => fixture.container.querySelector<HTMLElement>(
            "[data-timeline-content-layer]",
        );
        expect(fixture.container.querySelector(".mx_ScrollPanel")).not.toBeNull();
        expect(presentation()?.getAttribute("aria-busy")).toBe("true");
        expect(contentLayer()?.className).toContain("opacity-0");
        expect(contentLayer()?.className).toContain("transition-none");
        expect(contentLayer()?.className).not.toContain("transition-opacity");
        expect(scrollToBottom).not.toHaveBeenCalled();

        act(() => vi.advanceTimersByTime(499));
        expect(
            fixture.container.querySelector("[data-timeline-loading-overlay]")?.className,
        ).toContain("opacity-0");

        act(() => vi.advanceTimersByTime(1));
        expect(
            fixture.container.querySelector("[data-timeline-loading-overlay]")?.className,
        ).toContain("opacity-100");

        // Once the snapshot commits, frame-1 layout reconciles height and pins to bottom synchronously before reveal.
        renderPanel(fixture, panelProps({
            isViewingHistory: false,
            presentationPending: false,
            presentationGeneration: 4,
            viewKey: "!room:example.com:live",
        }));

        expect(reconcile).toHaveBeenCalledWith("initial-pin");
        expect(scrollToBottom).toHaveBeenCalledTimes(1);
        expect(presentation()?.getAttribute("aria-busy")).toBe("false");
        expect(contentLayer()?.className).toContain("opacity-100");
        expect(contentLayer()?.className).toContain("transition-opacity");
        expect(contentLayer()?.className).toContain("duration-100");
        expect(
            fixture.container.querySelector("[data-timeline-loading-overlay]")?.className,
        ).toContain("opacity-0");

        // One non-blocking post-paint follow-up frame re-pins while still stuck at bottom.
        await frames.flushWork(1);

        expect(reconcile).toHaveBeenCalledWith("initial-pin-followup");
        expect(scrollToBottom).toHaveBeenCalledTimes(2);
        expect(presentation()?.getAttribute("aria-busy")).toBe("false");
        expect(contentLayer()?.className).toContain("opacity-100");

        renderPanel(fixture, panelProps({
            presentationPending: true,
            presentationGeneration: 4,
            viewKey: "!room:example.com:live",
        }));
        act(() => vi.advanceTimersByTime(1_000));
        expect(presentation()?.getAttribute("aria-busy")).toBe("false");
        expect(contentLayer()?.className).toContain("opacity-100");
        expect(
            fixture.container.querySelector("[data-timeline-loading-overlay]")?.className,
        ).toContain("opacity-0");

        renderPanel(fixture, panelProps({
            isLiveTimeline: true,
            isViewingHistory: true,
            presentationGeneration: 4,
            viewKey: "!room:example.com:live",
        }));
        renderPanel(fixture, panelProps({
            isLiveTimeline: true,
            isViewingHistory: false,
            presentationGeneration: 4,
            viewKey: "!room:example.com:live",
        }));
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });

        expect(scrollToBottom).toHaveBeenCalledTimes(2);
    });

    it("skips the post-paint follow-up bottom pin if the user scrolled away from bottom", async () => {
        vi.useFakeTimers();
        fixture = createTimelinePanelFixture();
        const frames = installFrameHarness();
        const scrollToBottom = vi.spyOn(ScrollPanelScrollStateController.prototype, "scrollToBottom");

        renderPanel(fixture, panelProps({
            isViewingHistory: false,
            presentationGeneration: 41,
            viewKey: "!room:example.com:live-user-scroll",
        }));

        expect(scrollToBottom).toHaveBeenCalledTimes(1);
        const viewport = fixture.container.querySelector<HTMLElement>(".mx_ScrollPanel")!;
        Object.defineProperties(viewport, {
            clientHeight: { configurable: true, value: 600 },
            scrollHeight: { configurable: true, value: 1_800 },
            scrollTop: { configurable: true, value: 400, writable: true },
        });
        act(() => {
            viewport.dispatchEvent(new Event("scroll", { bubbles: true }));
        });

        await frames.flushWork(2);
        expect(scrollToBottom).toHaveBeenCalledTimes(1);
    });

    it("mounts the real viewport without requesting pagination during initial loading", () => {
        vi.useFakeTimers();
        fixture = createTimelinePanelFixture();
        const paginateBackward = vi.fn().mockResolvedValue(undefined);
        const paginateForward = vi.fn().mockResolvedValue(undefined);

        renderPanel(fixture, panelProps({
            events: [],
            eventById: new Map(),
            hitEnd: false,
            hitStart: false,
            presentationPending: true,
            items: [],
            paginateBackward,
            paginateForward,
            presentationGeneration: 10,
            viewKey: "!room:example.com:live-loading",
        }));

        expect(fixture.container.querySelector(".mx_ScrollPanel")).not.toBeNull();
        expect(fixture.container.querySelector("[data-initial-timeline-skeleton]")).toBeNull();
        expect(
            fixture.container.querySelector("[data-timeline-content-layer]")?.getAttribute("inert"),
        ).not.toBeNull();

        act(() => vi.advanceTimersByTime(1_000));

        expect(paginateBackward).not.toHaveBeenCalled();
        expect(paginateForward).not.toHaveBeenCalled();
        expect(
            fixture.container.querySelector("[data-timeline-loading-overlay]")?.className,
        ).toContain("opacity-100");
    });

    it("leaves SDK event-focused timelines under anchor restoration control", () => {
        fixture = createTimelinePanelFixture();
        const scrollToBottom = vi.spyOn(ScrollPanelScrollStateController.prototype, "scrollToBottom");

        renderPanel(fixture, panelProps({
            focusedEventId: "$event",
            isLiveTimeline: false,
            isViewingHistory: true,
            presentationGeneration: 5,
            viewKey: "!room:example.com:event:$event",
        }));

        expect(scrollToBottom).not.toHaveBeenCalled();
    });

    it("does not flash the history jump control while a live destination settles", async () => {
        vi.useFakeTimers();
        fixture = createTimelinePanelFixture();
        const frames = installFrameHarness();
        const jumpToPresent = () => Array.from(fixture.container.querySelectorAll("button"))
            .find((button) => button.textContent?.includes("Jump to present"));

        renderPanel(fixture, panelProps({
            focusedEventId: "$event",
            isLiveTimeline: false,
            isViewingHistory: true,
            positionBlocked: true,
            presentationGeneration: 7,
            viewKey: "!room:example.com:event:$event",
        }));
        expect(jumpToPresent()).toBeUndefined();

        renderPanel(fixture, panelProps({
            focusedEventId: "$event",
            isLiveTimeline: false,
            isViewingHistory: true,
            positionBlocked: false,
            presentationGeneration: 7,
            viewKey: "!room:example.com:event:$event",
        }));
        await frames.flushWork(2);
        expect(jumpToPresent()).toBeDefined();

        renderPanel(fixture, panelProps({
            focusedEventId: null,
            isViewingHistory: false,
            presentationGeneration: 8,
            viewKey: "!room:example.com:live",
        }));

        expect(jumpToPresent()).toBeUndefined();
        await frames.flushWork(2);
        expect(jumpToPresent()).toBeUndefined();
    });
});


describe("TimelinePanel live handover", () => {
    it("keeps the committed viewport and saved offset when the subscription becomes live", async () => {
        vi.useFakeTimers();
        const fixture = createTimelinePanelFixture();
        const frames = installFrameHarness();
        const ref = createRef<TimelinePanelHandle>();
        const scrollToBottom = vi.spyOn(ScrollPanelScrollStateController.prototype, "scrollToBottom");
        const earlier = textEvent({ id: "$earlier" });
        const saved = textEvent({ id: "$saved" });
        const newer = textEvent({ id: "$newer" });
        const render = async (props: TimelinePanelProps) => {
            await act(async () => fixture.root.render(<UserInfoPopoverProvider><TimelinePanel ref={ref} {...props} /></UserInfoPopoverProvider>));
        };
        try {
            const base = panelProps({ events: [earlier, saved, newer], items: [item(earlier), item(saved), item(newer)],
                isLiveTimeline: false, isViewingHistory: true, positionBlocked: true,
                viewKey: "!room:example.com:event:$saved", hitStart: false });
            await render(base);
            const viewport = fixture.container.querySelector<HTMLElement>(".mx_ScrollPanel")!;
            const row = fixture.container.querySelector<HTMLElement>('[data-timeline-remote-event-id="$saved"]')!;
            const list = viewport.querySelector<HTMLElement>(".mx_RoomView_MessageList")!;
            const contentHeight = () => list.children.length * 400;
            const listHeight = () => Math.max(contentHeight(), Number.parseFloat(list.style.height) || 0);
            Object.defineProperties(viewport, { clientHeight: { configurable: true, get: () => 200 }, scrollHeight: { configurable: true, get: listHeight } });
            Object.defineProperty(list, "clientHeight", { configurable: true, get: listHeight });
            vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
                return this.parentElement === list ? Array.from(list.children).indexOf(this) * 400 : 0;
            });
            vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this.parentElement === list ? 400 : 0; });
            const originalBounds = HTMLElement.prototype.getBoundingClientRect;
            vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
                return this.parentElement === list ? new DOMRect(0, this.offsetTop - viewport.scrollTop, 400, 400) : originalBounds.call(this);
            });
            viewport.getBoundingClientRect = () => new DOMRect(0, 0, 400, 200);
            await act(async () => { expect(ref.current?.scrollToEvent("$saved", { smooth: false, viewportOffset: 37 })).toBe(true); });
            expect(row.offsetTop - viewport.scrollTop).toBe(37);
            await render({ ...base, positionBlocked: false });
            await frames.flushWork(6);
            const before = row.offsetTop - viewport.scrollTop;
            scrollToBottom.mockClear();
            const liveEvents = [earlier, saved, newer, textEvent({ id: "$incoming" })].map((event) => ({ ...event, timeline_item_id: `live:${event.remote_event_id}` }));
            await render({ ...base, events: liveEvents, items: liveEvents.map(item), isLiveTimeline: true,
                isViewingHistory: false, positionBlocked: false });
            await frames.flushWork(6);
            expect(fixture.container.querySelector(".mx_ScrollPanel")).toBe(viewport);
            expect(fixture.container.querySelector('[data-timeline-remote-event-id="$saved"]')).toBe(row);
            expect(row.offsetTop - viewport.scrollTop).toBe(before);
            expect(scrollToBottom).not.toHaveBeenCalled();
        } finally {
            await cleanupTimelinePanelFixture(fixture);
            vi.restoreAllMocks(); vi.useRealTimers();
        }
    });
});

describe("TimelinePanel room-switch performance marks", () => {
    let fixture: TimelinePanelFixture;

    afterEach(async () => {
        if (fixture) await cleanupTimelinePanelFixture(fixture);
        resetRoomSwitchPerformanceForTests();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it("marks timeline-first-commit when items mount while pending, separates timeline-settled, and never re-fires for the same key", async () => {
        vi.useFakeTimers();
        resetRoomSwitchPerformanceForTests();
        fixture = createTimelinePanelFixture();
        const frames = installFrameHarness();
        const markSpy = vi.spyOn(performance, "mark");
        const firstCommitCalls = () => markSpy.mock.calls.filter(
            ([name]) => name === `${ROOM_SWITCH_MARK_PREFIX}timeline-first-commit`,
        );
        const settledCalls = () => markSpy.mock.calls.filter(
            ([name]) => name === `${ROOM_SWITCH_MARK_PREFIX}timeline-settled`,
        );

        const firstEvent = textEvent({ id: "$first" });
        const secondEvent = textEvent({ id: "$second" });

        // Empty + pending: neither mark should fire yet.
        renderPanel(fixture, panelProps({
            events: [],
            eventById: new Map(),
            items: [],
            presentationPending: true,
            presentationGeneration: 7,
            viewKey: "!room:example.com:live",
        }));
        expect(firstCommitCalls()).toHaveLength(0);
        expect(settledCalls()).toHaveLength(0);

        // Items mount while initialPresentationPending is still true:
        // timeline-first-commit fires immediately, timeline-settled stays pending.
        renderPanel(fixture, panelProps({
            events: [firstEvent],
            eventById: new Map([[firstEvent.remote_event_id!, firstEvent]]),
            items: [item(firstEvent)],
            presentationPending: true,
            presentationGeneration: 7,
            viewKey: "!room:example.com:live",
        }));
        expect(firstCommitCalls()).toHaveLength(1);
        expect(firstCommitCalls()[0]?.[1]).toEqual({
            detail: {
                generation: 7,
                roomId: "!room:example.com",
                rowCount: 1,
            },
        });
        expect(settledCalls()).toHaveLength(0);

        // Once initialPresentationPending clears, timeline-settled fires once and timeline-first-commit does not re-fire.
        renderPanel(fixture, panelProps({
            events: [firstEvent],
            eventById: new Map([[firstEvent.remote_event_id!, firstEvent]]),
            items: [item(firstEvent)],
            presentationPending: false,
            presentationGeneration: 7,
            viewKey: "!room:example.com:live",
        }));
        await frames.flushWork(6);

        expect(firstCommitCalls()).toHaveLength(1);
        expect(settledCalls()).toHaveLength(1);
        expect(settledCalls()[0]?.[1]).toEqual({
            detail: {
                generation: 7,
                roomId: "!room:example.com",
                rowCount: 1,
            },
        });

        // Subsequent item updates for the same (presentationGeneration, roomId, viewKey) must not re-fire either mark.
        renderPanel(fixture, panelProps({
            events: [firstEvent, secondEvent],
            eventById: new Map([
                [firstEvent.remote_event_id!, firstEvent],
                [secondEvent.remote_event_id!, secondEvent],
            ]),
            items: [item(firstEvent), item(secondEvent)],
            presentationPending: false,
            presentationGeneration: 7,
            viewKey: "!room:example.com:live",
        }));
        await frames.flushWork(2);

        expect(firstCommitCalls()).toHaveLength(1);
        expect(settledCalls()).toHaveLength(1);
    });

    it("marks timeline-first-commit and timeline-settled once when an empty room settles", async () => {
        vi.useFakeTimers();
        resetRoomSwitchPerformanceForTests();
        fixture = createTimelinePanelFixture();
        const frames = installFrameHarness();
        const markSpy = vi.spyOn(performance, "mark");
        const firstCommitCalls = () => markSpy.mock.calls.filter(
            ([name]) => name === `${ROOM_SWITCH_MARK_PREFIX}timeline-first-commit`,
        );
        const settledCalls = () => markSpy.mock.calls.filter(
            ([name]) => name === `${ROOM_SWITCH_MARK_PREFIX}timeline-settled`,
        );

        renderPanel(fixture, panelProps({
            events: [],
            eventById: new Map(),
            items: [],
            presentationPending: true,
            presentationGeneration: 8,
            roomId: "!empty:example.com",
            viewKey: "!empty:example.com:live",
        }));
        expect(firstCommitCalls()).toHaveLength(0);
        expect(settledCalls()).toHaveLength(0);

        renderPanel(fixture, panelProps({
            events: [],
            eventById: new Map(),
            items: [],
            presentationPending: false,
            presentationGeneration: 8,
            roomId: "!empty:example.com",
            viewKey: "!empty:example.com:live",
        }));
        await frames.flushWork(6);

        expect(firstCommitCalls()).toHaveLength(1);
        expect(firstCommitCalls()[0]?.[1]).toEqual({
            detail: {
                generation: 8,
                roomId: "!empty:example.com",
                rowCount: 0,
            },
        });
        expect(settledCalls()).toHaveLength(1);
        expect(settledCalls()[0]?.[1]).toEqual({
            detail: {
                generation: 8,
                roomId: "!empty:example.com",
                rowCount: 0,
            },
        });
    });
});
