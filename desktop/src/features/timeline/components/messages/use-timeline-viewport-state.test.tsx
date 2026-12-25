// @vitest-environment happy-dom
import { act, type RefObject } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ScrollPanel } from "./scroll-panel";
import { useTimelineViewportState } from "./use-timeline-viewport-state";

interface ViewportSnapshot {
    isFarFromBottom: boolean;
    measured: ReadonlySet<string> | null;
    visible: ReadonlySet<string> | null;
}

function buildScrollDom(rowTops: Record<string, number>, getViewportHeight: () => number) {
    const scrollNode = document.createElement("div");
    scrollNode.className = "mx_ScrollPanel";
    scrollNode.getBoundingClientRect = () => new DOMRect(0, 0, 400, getViewportHeight());
    const list = document.createElement("ol");
    list.className = "mx_RoomView_MessageList";
    for (const [id, top] of Object.entries(rowTops)) {
        const row = document.createElement("li");
        row.dataset.timelineRemoteEventId = id;
        row.getBoundingClientRect = () => new DOMRect(0, top, 400, 40);
        list.append(row);
    }
    scrollNode.append(list);
    document.body.append(scrollNode);
    return scrollNode;
}

describe("useTimelineViewportState", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        document.body.innerHTML = "";
    });

    it("measures newly added trackedEventIds synchronously without 1-rAF off-view lag", async () => {
        const queuedFrames: FrameRequestCallback[] = [];
        vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
            queuedFrames.push(cb);
            return queuedFrames.length;
        });
        vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

        const scrollNode = buildScrollDom({ $rootA: 20, $rootB: 80, $rootOff: 600 }, () => 400);
        const scrollPanelRef: RefObject<ScrollPanel | null> = {
            current: {
                getScrollNode: () => scrollNode,
                isAtBottom: () => true,
            } as unknown as ScrollPanel,
        };

        const snapshots: ViewportSnapshot[] = [];
        const offViewDuringRender: string[][] = [];
        function Harness({ tracked }: { tracked?: ReadonlySet<string> }) {
            const state = useTimelineViewportState({
                eventsLength: 3,
                isViewingHistory: false,
                items: [],
                scrollPanelRef,
                trackedEventIds: tracked,
            });
            snapshots.push({
                isFarFromBottom: state.isFarFromBottom,
                measured: state.measuredTrackedEventIds,
                visible: state.visibleTrackedEventIds,
            });
            const offView = tracked
                ? Array.from(tracked).filter((id) => (
                    state.visibleTrackedEventIds !== null
                    && state.measuredTrackedEventIds !== null
                    && state.measuredTrackedEventIds.has(id)
                    && !state.visibleTrackedEventIds.has(id)
                ))
                : [];
            offViewDuringRender.push(offView);
            return null;
        }

        const container = document.createElement("div");
        const root = createRoot(container);
        try {
            await act(async () => {
                root.render(<Harness tracked={new Set(["$rootA"])} />);
            });
            expect(snapshots.at(-1)?.visible).toEqual(new Set(["$rootA"]));
            expect(snapshots.at(-1)?.measured).toEqual(new Set(["$rootA"]));
            expect(offViewDuringRender.every((ids) => ids.length === 0)).toBe(true);

            // Second already-mounted visible root becomes unread while rAF has NOT flushed.
            offViewDuringRender.length = 0;
            await act(async () => {
                root.render(<Harness tracked={new Set(["$rootA", "$rootB"])} />);
            });
            // Neither the intermediate pre-layout render nor the post-layout render marks $rootB off-view.
            expect(offViewDuringRender).toEqual([[], []]);
            expect(snapshots.at(-1)?.measured).toEqual(new Set(["$rootA", "$rootB"]));
            expect(snapshots.at(-1)?.visible).toEqual(new Set(["$rootA", "$rootB"]));

            // An already-mounted off-view root is detected synchronously without waiting for rAF.
            await act(async () => {
                root.render(<Harness tracked={new Set(["$rootA", "$rootB", "$rootOff"])} />);
            });
            expect(snapshots.at(-1)?.measured).toEqual(new Set(["$rootA", "$rootB", "$rootOff"]));
            expect(snapshots.at(-1)?.visible).toEqual(new Set(["$rootA", "$rootB"]));
            expect(offViewDuringRender.at(-1)).toEqual(["$rootOff"]);
        } finally {
            await act(async () => root.unmount());
        }
    });

    it("re-measures tracked visibility when scrollNode resizes via ResizeObserver", async () => {
        const callbacks: ResizeObserverCallback[] = [];
        const observed: Element[] = [];
        const disconnect = vi.fn();
        class MockResizeObserver {
            constructor(cb: ResizeObserverCallback) {
                callbacks.push(cb);
            }
            observe(target: Element) {
                observed.push(target);
            }
            unobserve() {}
            disconnect() {
                disconnect();
            }
        }
        vi.stubGlobal("ResizeObserver", MockResizeObserver);

        let nextFrameId = 1;
        const frames = new Map<number, FrameRequestCallback>();
        vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
            const id = nextFrameId++;
            frames.set(id, cb);
            return id;
        });
        vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
            frames.delete(id);
        });
        const flushFrames = async () => {
            await act(async () => {
                const pending = Array.from(frames.entries());
                frames.clear();
                for (const [, cb] of pending) cb(0);
            });
        };

        let viewportHeight = 400;
        const scrollNode = buildScrollDom({ $rootTop: 20, $rootLower: 300 }, () => viewportHeight);
        const scrollPanelRef: RefObject<ScrollPanel | null> = {
            current: {
                getScrollNode: () => scrollNode,
                isAtBottom: () => true,
            } as unknown as ScrollPanel,
        };

        let latestVisible: ReadonlySet<string> | null = null;
        function Harness({ tracked }: { tracked: ReadonlySet<string> }) {
            const state = useTimelineViewportState({
                eventsLength: 2,
                isViewingHistory: false,
                items: [],
                scrollPanelRef,
                trackedEventIds: tracked,
            });
            latestVisible = state.visibleTrackedEventIds;
            return null;
        }

        const tracked = new Set(["$rootTop", "$rootLower"]);
        const container = document.createElement("div");
        const root = createRoot(container);
        try {
            await act(async () => {
                root.render(<Harness tracked={tracked} />);
            });
            await flushFrames();
            const messageList = scrollNode.querySelector(".mx_RoomView_MessageList")!;
            expect(observed).toEqual([scrollNode, messageList]);
            expect(latestVisible).toEqual(new Set(["$rootTop", "$rootLower"]));

            // Shrink viewport without scrolling so $rootLower moves off-view.
            viewportHeight = 200;
            for (const cb of callbacks) cb([], {} as ResizeObserver);
            await flushFrames();
            expect(latestVisible).toEqual(new Set(["$rootTop"]));

            // Expand viewport back so $rootLower re-enters view.
            viewportHeight = 400;
            for (const cb of callbacks) cb([], {} as ResizeObserver);
            await flushFrames();
            expect(latestVisible).toEqual(new Set(["$rootTop", "$rootLower"]));
        } finally {
            await act(async () => root.unmount());
        }
        expect(disconnect).toHaveBeenCalled();
    });

    it("degrades safely when ResizeObserver is unavailable or null", async () => {
        for (const stub of [undefined, null]) {
            vi.stubGlobal("ResizeObserver", stub);
            const scrollNode = buildScrollDom({ $rootA: 10 }, () => 400);
            const scrollPanelRef: RefObject<ScrollPanel | null> = {
                current: {
                    getScrollNode: () => scrollNode,
                    isAtBottom: () => true,
                } as unknown as ScrollPanel,
            };

            let latestVisible: ReadonlySet<string> | null = null;
            function Harness() {
                const state = useTimelineViewportState({
                    eventsLength: 1,
                    isViewingHistory: false,
                    items: [],
                    scrollPanelRef,
                    trackedEventIds: new Set(["$rootA"]),
                });
                latestVisible = state.visibleTrackedEventIds;
                return null;
            }

            const container = document.createElement("div");
            const root = createRoot(container);
            try {
                await act(async () => {
                    root.render(<Harness />);
                });
                expect(latestVisible).toEqual(new Set(["$rootA"]));
            } finally {
                await act(async () => root.unmount());
            }
        }
    });

    it("tracks late-mounted and swapped scrollNodes even when hook dependencies do not change", async () => {
        const activeTargets = new Set<Element>();
        class MockResizeObserver {
            observe(target: Element) {
                activeTargets.add(target);
            }
            unobserve(target: Element) {
                activeTargets.delete(target);
            }
            disconnect() {
                activeTargets.clear();
            }
        }
        vi.stubGlobal("ResizeObserver", MockResizeObserver);

        let currentNode: HTMLElement | null = null;
        const scrollPanelRef: RefObject<ScrollPanel | null> = {
            current: {
                getScrollNode: () => currentNode,
                isAtBottom: () => true,
            } as unknown as ScrollPanel,
        };
        const items: never[] = [];
        const tracked = new Set(["$rootA"]);

        function Harness({ tick: _tick }: { tick: number }) {
            useTimelineViewportState({
                eventsLength: 1,
                isViewingHistory: false,
                items,
                scrollPanelRef,
                trackedEventIds: tracked,
            });
            return null;
        }

        const container = document.createElement("div");
        const root = createRoot(container);
        try {
            await act(async () => { root.render(<Harness tick={0} />); });
            expect(Array.from(activeTargets)).toEqual([]);

            const first = buildScrollDom({ $rootA: 10 }, () => 400);
            const firstList = first.querySelector(".mx_RoomView_MessageList")!;
            currentNode = first;
            await act(async () => { root.render(<Harness tick={1} />); });
            expect(activeTargets.size).toBe(2);
            expect(activeTargets.has(first)).toBe(true);
            expect(activeTargets.has(firstList)).toBe(true);

            const second = buildScrollDom({ $rootA: 10 }, () => 400);
            const secondList = second.querySelector(".mx_RoomView_MessageList")!;
            currentNode = second;
            await act(async () => { root.render(<Harness tick={2} />); });
            expect(activeTargets.size).toBe(2);
            expect(activeTargets.has(first)).toBe(false);
            expect(activeTargets.has(firstList)).toBe(false);
            expect(activeTargets.has(second)).toBe(true);
            expect(activeTargets.has(secondList)).toBe(true);
        } finally {
            await act(async () => root.unmount());
        }
        expect(Array.from(activeTargets)).toEqual([]);
    });

    it("notifies onViewportUpdated when .mx_RoomView_MessageList resizes via ResizeObserver", async () => {
        const callbacks: ResizeObserverCallback[] = [];
        const observed: Element[] = [];
        class MockResizeObserver {
            constructor(cb: ResizeObserverCallback) {
                callbacks.push(cb);
            }
            observe(target: Element) {
                observed.push(target);
            }
            unobserve() {}
            disconnect() {}
        }
        vi.stubGlobal("ResizeObserver", MockResizeObserver);

        let nextFrameId = 1;
        const frames = new Map<number, FrameRequestCallback>();
        vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
            const id = nextFrameId++;
            frames.set(id, cb);
            return id;
        });
        vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
            frames.delete(id);
        });
        const flushFrames = async () => {
            await act(async () => {
                const pending = Array.from(frames.entries());
                frames.clear();
                for (const [, cb] of pending) cb(0);
            });
        };

        const scrollNode = buildScrollDom({ $m1: 20 }, () => 400);
        const messageList = scrollNode.querySelector(".mx_RoomView_MessageList")!;
        const scrollPanelRef: RefObject<ScrollPanel | null> = {
            current: {
                getScrollNode: () => scrollNode,
                isAtBottom: () => true,
            } as unknown as ScrollPanel,
        };
        const onViewportUpdated = vi.fn();

        function Harness() {
            useTimelineViewportState({
                eventsLength: 1,
                isViewingHistory: false,
                items: [],
                onViewportUpdated,
                scrollPanelRef,
            });
            return null;
        }

        const container = document.createElement("div");
        const root = createRoot(container);
        try {
            await act(async () => {
                root.render(<Harness />);
            });
            await flushFrames();
            expect(observed).toContain(scrollNode);
            expect(observed).toContain(messageList);

            onViewportUpdated.mockClear();
            for (const cb of callbacks) {
                cb([{ target: messageList } as ResizeObserverEntry], {} as ResizeObserver);
            }
            await flushFrames();
            expect(onViewportUpdated).toHaveBeenCalledTimes(1);
        } finally {
            await act(async () => root.unmount());
        }
    });
});
