// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UserInfoPopoverProvider } from "@/features/user-info-popover";
import { TimelinePanel, type TimelinePanelProps } from "./timeline-panel";
import { item, textEvent } from "./message-panel-test-utils";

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

describe("TimelinePanel loading overlay and suspended fill", () => {
    let fixture: TimelinePanelFixture;

    afterEach(async () => {
        if (fixture) {
            await cleanupTimelinePanelFixture(fixture);
        }
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it("keeps the loading overlay visible across cold-opening, focus, and initial fill until content reveals", async () => {
        vi.useFakeTimers();
        fixture = createTimelinePanelFixture();
        const frames = installFrameHarness();
        const overlay = () => fixture.container.querySelector<HTMLElement>("[data-timeline-loading-overlay]");
        const contentLayer = () => fixture.container.querySelector<HTMLElement>("[data-timeline-content-layer]");

        const base = panelProps({
            presentationPending: true,
            positionBlocked: true,
            hitStart: false,
            presentationGeneration: 11,
            viewKey: "!room:example.com:live",
        });
        renderPanel(fixture, base);

        act(() => vi.advanceTimersByTime(300));
        expect(overlay()?.className).toContain("opacity-0");
        expect(contentLayer()?.className).toContain("opacity-0");

        // Cold open completes, but focus / backfill still conceals the content layer.
        renderPanel(fixture, { ...base, presentationPending: false });
        act(() => vi.advanceTimersByTime(200));
        expect(overlay()?.className).toContain("opacity-100");
        expect(contentLayer()?.className).toContain("opacity-0");

        // Focused open swaps viewKey while initial fill continues — spinner stays visible without dropping out.
        renderPanel(fixture, {
            ...base,
            presentationPending: false,
            isLiveTimeline: false,
            isViewingHistory: true,
            viewKey: "!room:example.com:event:$event",
        });
        act(() => vi.advanceTimersByTime(1_000));
        expect(overlay()?.className).toContain("opacity-100");
        expect(contentLayer()?.className).toContain("opacity-0");

        renderPanel(fixture, {
            ...base,
            presentationPending: false,
            positionBlocked: false,
            isLiveTimeline: false,
            isViewingHistory: true,
            hitStart: true,
            viewKey: "!room:example.com:event:$event",
        });
        await frames.flushWork(6);

        expect(contentLayer()?.className).toContain("opacity-100");
        expect(overlay()?.className).toContain("opacity-0");
        expect(fixture.container.querySelector('[data-timeline-presentation-settled="true"]')).toBeTruthy();
    });

    it("does not flash the loading overlay when a fast open settles before 500ms", async () => {
        vi.useFakeTimers();
        fixture = createTimelinePanelFixture();
        const frames = installFrameHarness();
        const overlay = () => fixture.container.querySelector<HTMLElement>("[data-timeline-loading-overlay]");
        const contentLayer = () => fixture.container.querySelector<HTMLElement>("[data-timeline-content-layer]");

        renderPanel(fixture, panelProps({
            presentationPending: false,
            presentationGeneration: 12,
            viewKey: "!room:example.com:fast-cache",
        }));

        act(() => vi.advanceTimersByTime(100));
        expect(overlay()?.className).toContain("opacity-0");

        await frames.flushWork(6);
        expect(contentLayer()?.className).toContain("opacity-100");
        expect(overlay()?.className).toContain("opacity-0");

        act(() => vi.advanceTimersByTime(1_000));
        expect(overlay()?.className).toContain("opacity-0");
    });

    it("suppresses the loading overlay on terminal error or unavailable states and re-enables on retry", () => {
        vi.useFakeTimers();
        fixture = createTimelinePanelFixture();
        const overlay = () => fixture.container.querySelector<HTMLElement>("[data-timeline-loading-overlay]");
        const contentLayer = () => fixture.container.querySelector<HTMLElement>("[data-timeline-content-layer]");

        const base = panelProps({
            presentationPending: false,
            positionBlocked: true,
            suppressLoadingIndicator: true,
            presentationGeneration: 13,
            viewKey: "!room:example.com:error",
        });
        renderPanel(fixture, base);

        act(() => vi.advanceTimersByTime(2_000));
        expect(contentLayer()?.className).toContain("opacity-0");
        expect(overlay()?.className).toContain("opacity-0");

        // Retry clears the terminal error while positionBlocked remains true.
        renderPanel(fixture, { ...base, suppressLoadingIndicator: false });
        act(() => vi.advanceTimersByTime(499));
        expect(overlay()?.className).toContain("opacity-0");
        act(() => vi.advanceTimersByTime(1));
        expect(overlay()?.className).toContain("opacity-100");

        // Another failure hides the spinner immediately.
        renderPanel(fixture, { ...base, suppressLoadingIndicator: true });
        expect(overlay()?.className).toContain("opacity-0");
    });

    it("settles initial presentation when suspendRoomScroll disables filling before checkFillState runs and resumes fill later", async () => {
        vi.useFakeTimers();
        fixture = createTimelinePanelFixture();
        const frames = installFrameHarness();
        const paginateBackward = vi.fn().mockResolvedValue(undefined);
        const contentLayer = () => fixture.container.querySelector<HTMLElement>("[data-timeline-content-layer]");

        const base = panelProps({
            hitStart: false,
            paginateBackward,
            presentationGeneration: 14,
            presentationPending: false,
            suspendRoomScroll: true,
            viewKey: "!room:example.com:direct-thread",
        });
        renderPanel(fixture, base);

        const viewport = fixture.container.querySelector<HTMLElement>(".mx_ScrollPanel")!;
        Object.defineProperties(viewport, {
            clientHeight: { configurable: true, value: 600 },
            scrollHeight: { configurable: true, value: 80 },
        });

        await frames.flushWork(6);

        expect(contentLayer()?.className).toContain("opacity-100");
        expect(contentLayer()?.hasAttribute("inert")).toBe(false);
        expect(fixture.container.querySelector('[data-timeline-presentation-settled="true"]')).toBeTruthy();
        expect(paginateBackward).not.toHaveBeenCalled();

        // Closing the thread or focusing the room re-enables fill without re-concealing the settled view.
        renderPanel(fixture, { ...base, suspendRoomScroll: false });
        expect(contentLayer()?.className).toContain("opacity-100");
        expect(fixture.container.querySelector('[data-timeline-presentation-settled="true"]')).toBeTruthy();

        await frames.flushWork(6);
        expect(paginateBackward).toHaveBeenCalled();
        expect(contentLayer()?.className).toContain("opacity-100");
    });

    it("caps initial automatic fills at 3 pages, shows Load older messages, and triggers one bounded manual fill on click", async () => {
        vi.useFakeTimers();
        fixture = createTimelinePanelFixture();
        const frames = installFrameHarness();

        let currentEvents = [textEvent({ id: "$msg-0" })];
        let pageNumber = 0;
        const paginateCalls: Array<{ reason?: string; includeStateEvents?: boolean }> = [];
        const renderCurrent = (backPaginating = false) => {
            renderPanel(fixture, panelProps({
                backPaginating,
                events: currentEvents,
                eventById: new Map(currentEvents.map((event) => [event.remote_event_id!, event])),
                items: currentEvents.map(item),
                hitStart: false,
                paginateBackward,
                presentationGeneration: 20,
                viewKey: "!room:example.com:capped-initial",
            }));
        };
        const paginateBackward = vi.fn(async (
            _clientId: string,
            _roomId: string,
            options?: { reason?: string; includeStateEvents?: boolean },
        ) => {
            paginateCalls.push({
                reason: options?.reason,
                includeStateEvents: options?.includeStateEvents,
            });
            pageNumber += 1;
            const older = textEvent({ id: `$older-${pageNumber}` });
            currentEvents = [older, ...currentEvents];
            renderCurrent(false);
            return true;
        });

        renderCurrent();
        const viewport = fixture.container.querySelector<HTMLElement>(".mx_ScrollPanel")!;
        Object.defineProperties(viewport, {
            clientHeight: { configurable: true, value: 600 },
            scrollHeight: { configurable: true, value: 120 },
            scrollTop: { configurable: true, value: 0, writable: true },
        });

        await frames.flushWork(20);

        expect(paginateBackward).toHaveBeenCalledTimes(3);
        expect(paginateCalls).toEqual([
            { reason: "ViewportFill", includeStateEvents: false },
            { reason: "ViewportFill", includeStateEvents: false },
            { reason: "ViewportFill", includeStateEvents: false },
        ]);
        expect(fixture.container.querySelector('[data-timeline-presentation-settled="true"]')).toBeTruthy();
        expect(fixture.container.textContent).not.toContain("Beginning of timeline");

        const topNotice = fixture.container.querySelector<HTMLElement>('[data-timeline-load-older="top"]');
        expect(topNotice).not.toBeNull();
        expect(topNotice?.hasAttribute("data-scroll-tokens")).toBe(false);

        const loadOlderButton = topNotice?.querySelector<HTMLButtonElement>("button");
        expect(loadOlderButton?.textContent).toContain("Load older messages");

        await act(async () => {
            loadOlderButton?.click();
            await vi.advanceTimersByTimeAsync(2);
        });
        await frames.flushWork(10);

        // Clicking Load older messages loads one bounded manual page with reason="Wheel" and does not cascade.
        expect(paginateBackward).toHaveBeenCalledTimes(4);
        expect(paginateCalls[3]).toEqual({ reason: "Wheel", includeStateEvents: false });
    });

    it("stalls cleanly on zero visible progress without re-triggering on spinner unmount or bottom-pin scroll and renders the empty Load older affordance", async () => {
        vi.useFakeTimers();
        fixture = createTimelinePanelFixture();
        const frames = installFrameHarness();

        const paginateBackward = vi.fn().mockResolvedValue(false);
        const base = panelProps({
            events: [],
            eventById: new Map(),
            items: [],
            hitStart: false,
            backPaginating: true,
            paginateBackward,
            presentationGeneration: 21,
            viewKey: "!room:example.com:empty-stalled",
        });
        renderPanel(fixture, base);

        const viewport = fixture.container.querySelector<HTMLElement>(".mx_ScrollPanel")!;
        Object.defineProperties(viewport, {
            clientHeight: { configurable: true, value: 600 },
            scrollHeight: { configurable: true, value: 600 },
            scrollTop: { configurable: true, value: 0, writable: true },
        });

        await frames.flushWork(10);
        expect(paginateBackward).toHaveBeenCalledTimes(1);
        expect(fixture.container.querySelector('[data-timeline-presentation-settled="true"]')).toBeTruthy();

        // Unmounting TimelineSpinner (backPaginating: true -> false) must NOT re-trigger pagination.
        renderPanel(fixture, { ...base, backPaginating: false });
        await frames.flushWork(10);
        expect(paginateBackward).toHaveBeenCalledTimes(1);

        // Programmatic bottom-pin scroll while still in the trigger zone must NOT re-trigger pagination.
        act(() => {
            viewport.dispatchEvent(new Event("scroll", { bubbles: true }));
        });
        await frames.flushWork(10);
        expect(paginateBackward).toHaveBeenCalledTimes(1);

        // Calm centered empty notice is visible without faking "Beginning of timeline".
        const emptyNotice = fixture.container.querySelector<HTMLElement>('[data-timeline-load-older="empty"]');
        expect(emptyNotice).not.toBeNull();
        expect(emptyNotice?.textContent).toContain("No recent messages");
        expect(emptyNotice?.textContent).toContain("Load older messages");
        expect(fixture.container.textContent).not.toContain("Beginning of timeline");

        // Clicking Load older messages manually triggers one Wheel pagination attempt.
        const loadButton = emptyNotice?.querySelector<HTMLButtonElement>("button");
        await act(async () => {
            loadButton?.click();
            await vi.advanceTimersByTimeAsync(2);
        });
        await frames.flushWork(6);
        expect(paginateBackward).toHaveBeenCalledTimes(2);
        expect(paginateBackward).toHaveBeenLastCalledWith(
            "client-1",
            "!room:example.com",
            expect.objectContaining({ reason: "Wheel", includeStateEvents: false }),
        );
    });

    it("reveals >= 1x viewport items on first layout commit, preserves MAX_INITIAL_FILL_PAGES = 3 lookahead cap, and suppresses top spinner while pinned at bottom", async () => {
        vi.useFakeTimers();
        fixture = createTimelinePanelFixture();
        const frames = installFrameHarness();
        const contentLayer = () => fixture.container.querySelector<HTMLElement>("[data-timeline-content-layer]");
        const topSpinner = () => fixture.container.querySelector<HTMLElement>('[data-scroll-tokens="pagination:top"]');

        let currentEvents = [textEvent({ id: "$msg-0" }), textEvent({ id: "$msg-1" })];
        let pageNumber = 0;
        const paginateReasons: Array<string | undefined> = [];
        let resolvePendingPage: (() => void) | null = null;

        const renderCurrent = (overrides: Partial<TimelinePanelProps> = {}) => {
            renderPanel(fixture, panelProps({
                events: currentEvents,
                eventById: new Map(currentEvents.map((event) => [event.remote_event_id!, event])),
                items: currentEvents.map(item),
                hitStart: false,
                paginateBackward,
                presentationGeneration: 30,
                viewKey: "!room:example.com:early-reveal-lookahead",
                ...overrides,
            }));
        };
        const paginateBackward = vi.fn(async (
            _clientId: string,
            _roomId: string,
            options?: { reason?: string },
        ) => {
            paginateReasons.push(options?.reason);
            pageNumber += 1;
            if (pageNumber === 1) {
                renderCurrent({ backPaginating: true });
                await new Promise<void>((resolve) => {
                    resolvePendingPage = resolve;
                });
            }
            const older = textEvent({ id: `$lookahead-${pageNumber}` });
            currentEvents = [older, ...currentEvents];
            renderCurrent({ backPaginating: false });
            return true;
        });

        // Start in cold-opening so we can wire realistic 1.4x viewport geometry (>= 1x, < 2x) before commit.
        renderCurrent({ presentationPending: true });
        const viewport = fixture.container.querySelector<HTMLElement>(".mx_ScrollPanel")!;
        const scrollHeightPx = 840;
        let scrollTopPx = 240;
        Object.defineProperties(viewport, {
            clientHeight: { configurable: true, value: 600 },
            scrollHeight: { configurable: true, get: () => scrollHeightPx },
            scrollTop: {
                configurable: true,
                get: () => scrollTopPx,
                set: (value: number) => {
                    scrollTopPx = Math.max(0, Math.min(value, scrollHeightPx - 600));
                },
            },
        });
        expect(contentLayer()?.className).toContain("opacity-0");

        // Snapshot commits (>= 1x viewport): reveals immediately on first layout commit without waiting for lookahead!
        renderCurrent({ presentationPending: false });
        expect(contentLayer()?.className).toContain("opacity-100");
        expect(contentLayer()?.hasAttribute("inert")).toBe(false);
        expect(fixture.container.querySelector('[data-timeline-presentation-settled="true"]')).toBeTruthy();

        // Post-paint triggers silent 1x-2x lookahead page 1.
        await frames.flushWork(3);
        expect(paginateBackward).toHaveBeenCalledTimes(1);

        // Even past the spinner reveal delay, silent initial lookahead while pinned at bottom must NOT show the top spinner.
        act(() => vi.advanceTimersByTime(500));
        expect(topSpinner()).toBeNull();

        // Complete page 1 and let pages 2 & 3 finish: lookahead stays capped strictly at MAX_INITIAL_FILL_PAGES = 3.
        expect(resolvePendingPage).not.toBeNull();
        await act(async () => {
            resolvePendingPage?.();
        });
        await frames.flushWork(16);

        expect(paginateBackward).toHaveBeenCalledTimes(3);
        expect(paginateReasons).toEqual(["ViewportFill", "ViewportFill", "ViewportFill"]);
        expect(topSpinner()).toBeNull();

        // After initial fill settles, a subsequent back-pagination renders the top spinner normally after reveal delay.
        renderCurrent({ backPaginating: true });
        act(() => vi.advanceTimersByTime(500));
        expect(topSpinner()).not.toBeNull();
    });

    it("keeps initialFillPending active when snapshot is shorter than 1x viewport until pagination fills >= 1x", async () => {
        vi.useFakeTimers();
        fixture = createTimelinePanelFixture();
        const frames = installFrameHarness();
        const contentLayer = () => fixture.container.querySelector<HTMLElement>("[data-timeline-content-layer]");

        let currentEvents = [textEvent({ id: "$short-0" })];
        let currentScrollHeight = 200;
        let resolvePage1!: () => void;

        const renderCurrent = (overrides: Partial<TimelinePanelProps> = {}) => {
            renderPanel(fixture, panelProps({
                events: currentEvents,
                eventById: new Map(currentEvents.map((event) => [event.remote_event_id!, event])),
                items: currentEvents.map(item),
                hitStart: false,
                paginateBackward,
                presentationGeneration: 31,
                viewKey: "!room:example.com:short-initial",
                ...overrides,
            }));
        };
        const paginateBackward = vi.fn(async () => {
            await new Promise<void>((resolve) => {
                resolvePage1 = resolve;
            });
            currentScrollHeight = 900;
            currentEvents = [textEvent({ id: "$short-older" }), ...currentEvents];
            renderCurrent();
            return false;
        });

        renderCurrent({ presentationPending: true });
        const viewport = fixture.container.querySelector<HTMLElement>(".mx_ScrollPanel")!;
        Object.defineProperties(viewport, {
            clientHeight: { configurable: true, value: 600 },
            scrollHeight: { configurable: true, get: () => currentScrollHeight },
            scrollTop: { configurable: true, value: 0, writable: true },
        });

        // Commit < 1x viewport height with !hitStart: stays concealed while initial fill runs.
        renderCurrent({ presentationPending: false });
        expect(contentLayer()?.className).toContain("opacity-0");
        expect(fixture.container.querySelector('[data-timeline-presentation-settled="false"]')).toBeTruthy();

        await frames.flushWork(3);
        expect(paginateBackward).toHaveBeenCalledTimes(1);
        expect(contentLayer()?.className).toContain("opacity-0");

        // Once page 1 fills >= 1x viewport, panel reveals immediately.
        await act(async () => {
            resolvePage1();
        });
        expect(contentLayer()?.className).toContain("opacity-100");
        expect(fixture.container.querySelector('[data-timeline-presentation-settled="true"]')).toBeTruthy();
    });
});
