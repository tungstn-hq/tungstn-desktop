// @vitest-environment happy-dom

import { describe, expect, it, vi } from "vitest";
import { ScrollPanelScrollStateController } from "./scroll-panel-scroll-state";

function defineNumber(target: object, property: string, value: number): void {
    Object.defineProperty(target, property, { configurable: true, value });
}

describe("ScrollPanelScrollStateController", () => {
    it("keeps following latest when committed layout grows beyond the height estimate", async () => {
        const scrollNode = document.createElement("div");
        const itemList = document.createElement("ol");
        const row = document.createElement("li");
        row.dataset.scrollTokens = "$latest";
        itemList.appendChild(row);
        defineNumber(scrollNode, "clientHeight", 500);
        defineNumber(itemList, "clientHeight", 2_000);
        defineNumber(row, "offsetTop", 0);
        defineNumber(row, "clientHeight", 1_900);
        // A pending row/layout update becomes visible when the new list height
        // commits. The earlier geometry estimate cannot predict the final edge.
        Object.defineProperty(scrollNode, "scrollHeight", {
            get: () => itemList.style.height ? 3_000 : 2_000,
        });
        let scrollTop = 1_500;
        Object.defineProperty(scrollNode, "scrollTop", {
            get: () => scrollTop,
            set: (value: number) => {
                scrollTop = Math.max(0, Math.min(value, scrollNode.scrollHeight - scrollNode.clientHeight));
            },
        });
        const controller = new ScrollPanelScrollStateController({
            clearActiveVisibleAnchor: vi.fn(),
            getItemList: () => itemList,
            getScrollIdlePromise: () => null,
            getScrollNode: () => scrollNode,
            isAtBottom: () => scrollNode.scrollHeight - scrollTop - scrollNode.clientHeight <= 1,
            isUnmounted: () => false,
            shouldStickToBottom: () => true,
            updateActiveVisibleAnchor: vi.fn(),
        });
        controller.reset(true);

        await controller.restoreSavedScrollState({ waitForScrollIdle: false });
        controller.saveScrollState();

        expect(scrollTop).toBe(2_500);
        expect(controller.getScrollState()).toEqual({ stuckAtBottom: true });
    });

    it("places the live edge without reading invalidated scroll geometry", () => {
        const scrollNode = document.createElement("div");
        const clearActiveVisibleAnchor = vi.fn();
        const isAtBottom = vi.fn(() => true);
        Object.defineProperty(scrollNode, "scrollHeight", {
            configurable: true,
            get: () => {
                throw new Error("scrollHeight must not be read during destination placement");
            },
        });
        const controller = new ScrollPanelScrollStateController({
            clearActiveVisibleAnchor,
            getItemList: () => null,
            getScrollIdlePromise: () => null,
            getScrollNode: () => scrollNode,
            isAtBottom,
            isUnmounted: () => false,
            shouldStickToBottom: () => true,
            updateActiveVisibleAnchor: vi.fn(),
        });

        controller.scrollToBottom();

        expect(controller.getScrollState()).toEqual({ stuckAtBottom: true });
        expect(clearActiveVisibleAnchor).toHaveBeenCalledOnce();
        expect(isAtBottom).not.toHaveBeenCalled();
    });

    it("keeps a live room entry pinned to the latest row while list height settles", async () => {
        const scrollNode = document.createElement("div");
        const itemList = document.createElement("ol");
        const row = document.createElement("li");
        itemList.appendChild(row);
        defineNumber(scrollNode, "clientHeight", 500);
        defineNumber(scrollNode, "scrollHeight", 1_000);
        defineNumber(row, "offsetTop", 0);
        defineNumber(row, "clientHeight", 900);

        const controller = new ScrollPanelScrollStateController({
            clearActiveVisibleAnchor: vi.fn(),
            getItemList: () => itemList,
            getScrollIdlePromise: () => null,
            getScrollNode: () => scrollNode,
            isAtBottom: () => true,
            isUnmounted: () => false,
            shouldStickToBottom: () => true,
            updateActiveVisibleAnchor: vi.fn(),
        });
        controller.reset(true);

        await controller.restoreSavedScrollState({ waitForScrollIdle: false });

        // Browsers clamp the intentionally oversized target to the exact
        // maximum after the list-height write.
        expect(scrollNode.scrollTop).toBeGreaterThanOrEqual(scrollNode.scrollHeight);
        expect(controller.getScrollState()).toEqual({ stuckAtBottom: true });
    });

    function createJustifyEndFixture({
        initialRows,
        viewportHeight = 666,
        viewportTop = 0,
        getScrollIdlePromise = () => null,
    }: {
        initialRows: Array<{ token: string; height: number }>;
        viewportHeight?: number;
        viewportTop?: number;
        getScrollIdlePromise?: () => Promise<void> | null;
    }) {
        const scrollNode = document.createElement("div");
        const itemList = document.createElement("ol");
        scrollNode.appendChild(itemList);

        const rowHeights = new Map<HTMLElement, number>();
        let currentViewportTop = viewportTop;
        let scrollTop = 0;

        const totalContentHeight = (): number => {
            let total = 0;
            for (const child of itemList.children) {
                total += rowHeights.get(child as HTMLElement) ?? 0;
            }
            return total;
        };

        const currentListHeight = (): number => {
            const explicit = Number.parseFloat(itemList.style.height);
            return Number.isFinite(explicit) && explicit > 0 ? explicit : totalContentHeight();
        };

        const offsetTopForRow = (target: HTMLElement): number => {
            const children = Array.from(itemList.children) as HTMLElement[];
            const index = children.indexOf(target);
            if (index === -1) return 0;
            let heightFromHere = 0;
            for (let i = index; i < children.length; i += 1) {
                heightFromHere += rowHeights.get(children[i]!) ?? 0;
            }
            return currentListHeight() - heightFromHere;
        };

        const makeRow = (token: string, height: number): HTMLLIElement => {
            const row = document.createElement("li");
            row.dataset.scrollTokens = token;
            row.dataset.timelineRemoteEventId = token;
            rowHeights.set(row, height);
            Object.defineProperties(row, {
                clientHeight: { configurable: true, get: () => rowHeights.get(row) ?? 0 },
                offsetTop: { configurable: true, get: () => offsetTopForRow(row) },
            });
            row.getBoundingClientRect = () => {
                const marginTop = Number.parseFloat(itemList.style.marginTop) || 0;
                const topShift = Number.parseFloat(itemList.style.top) || 0;
                const top = currentViewportTop + offsetTopForRow(row) + marginTop + topShift - scrollTop;
                const h = rowHeights.get(row) ?? 0;
                return new DOMRect(0, top, 720, h);
            };
            return row;
        };

        for (const spec of initialRows) {
            itemList.appendChild(makeRow(spec.token, spec.height));
        }

        Object.defineProperties(itemList, {
            clientHeight: { configurable: true, get: currentListHeight },
        });
        Object.defineProperties(scrollNode, {
            clientHeight: { configurable: true, get: () => viewportHeight },
            scrollHeight: {
                configurable: true,
                get: () => {
                    const marginTop = Number.parseFloat(itemList.style.marginTop) || 0;
                    const marginBottom = Number.parseFloat(itemList.style.marginBottom) || 0;
                    return Math.max(viewportHeight, currentListHeight() + marginTop + marginBottom);
                },
            },
            scrollTop: {
                configurable: true,
                get: () => scrollTop,
                set: (value: number) => {
                    const maxScrollTop = Math.max(0, scrollNode.scrollHeight - viewportHeight);
                    scrollTop = Math.max(0, Math.min(value, maxScrollTop));
                },
            },
        });
        scrollNode.getBoundingClientRect = () => new DOMRect(0, currentViewportTop, 720, viewportHeight);

        const controller = new ScrollPanelScrollStateController({
            clearActiveVisibleAnchor: vi.fn(),
            getItemList: () => itemList,
            getScrollIdlePromise,
            getScrollNode: () => scrollNode,
            isAtBottom: () => scrollNode.scrollHeight - scrollTop - viewportHeight <= 1,
            isUnmounted: () => false,
            shouldStickToBottom: () => true,
            updateActiveVisibleAnchor: vi.fn(),
        });

        return {
            controller,
            itemList,
            makeRow,
            rowHeights,
            scrollNode,
            setViewportTop: (next: number) => {
                currentViewportTop = next;
            },
            viewportOffsetOf: (row: HTMLElement) =>
                row.getBoundingClientRect().top - scrollNode.getBoundingClientRect().top,
        };
    }

    it("adjusts scrollTop without -2*delta drift when upward overflow grows list height", () => {
        const fixture = createJustifyEndFixture({
            initialRows: [
                { token: "$top", height: 200 },
                { token: "$tracked", height: 4_600 },
            ],
            viewportHeight: 666,
        });
        fixture.controller.reset(false);
        fixture.controller.updateHeightSync();
        expect(fixture.itemList.style.height).toBe("4800px");

        const tracked = fixture.controller.findNodeForToken("$tracked")!;
        fixture.scrollNode.scrollTop = 0;
        fixture.controller.saveScrollState();
        const beforeViewportTop = fixture.viewportOffsetOf(tracked);
        expect(beforeViewportTop).toBe(200);

        // Prepend 145px so contentHeight=4945 overflows upward past curOl=4800 (delta=145).
        const prepended = fixture.makeRow("$older", 145);
        fixture.itemList.prepend(prepended);
        expect(prepended.offsetTop).toBe(-145);
        expect(fixture.scrollNode.scrollHeight).toBe(4_800);

        fixture.controller.updateHeightSync();

        expect(fixture.itemList.style.height).toBe("5200px");
        expect(fixture.scrollNode.scrollTop).toBe(400);
        expect(prepended.offsetTop).toBe(255);
        expect(fixture.viewportOffsetOf(tracked)).toBe(beforeViewportTop);
        expect(fixture.controller.getScrollState().bottomOffset).toBe(4_600);
    });

    it("shrinks cleanly across bottom unfill while preserving tracked row position", () => {
        const fixture = createJustifyEndFixture({
            initialRows: [
                { token: "$older", height: 1_800 },
                { token: "$tracked", height: 3_200 },
                { token: "$bottom-unfill", height: 6_800 },
            ],
            viewportHeight: 666,
        });
        fixture.controller.reset(false);
        fixture.controller.updateHeightSync();
        expect(fixture.itemList.style.height).toBe("12000px");

        const tracked = fixture.controller.findNodeForToken("$tracked")!;
        fixture.scrollNode.scrollTop = 1_800;
        fixture.controller.saveScrollState();
        const beforeViewportTop = fixture.viewportOffsetOf(tracked);
        expect(beforeViewportTop).toBe(200);

        // Unfill removes 6,800px from the bottom; justify-end drops remaining rows down before height update.
        fixture.controller.findNodeForToken("$bottom-unfill")!.remove();
        expect(tracked.offsetTop).toBe(8_800);

        fixture.controller.updateHeightSync();

        expect(fixture.itemList.style.height).toBe("5200px");
        expect(fixture.scrollNode.scrollTop).toBe(1_800);
        expect(fixture.viewportOffsetOf(tracked)).toBe(beforeViewportTop);
    });

    it("prevents top pagination spinner unmount from snapping content upward near scrollTop zero", () => {
        const fixture = createJustifyEndFixture({
            initialRows: [
                { token: "pagination:top", height: 40 },
                { token: "$first-message", height: 400 },
                { token: "$rest", height: 4_380 },
            ],
            viewportHeight: 666,
        });
        fixture.controller.reset(false);
        fixture.controller.updateHeightSync();
        expect(fixture.itemList.style.height).toBe("5200px");

        const firstMessage = fixture.controller.findNodeForToken("$first-message")!;
        fixture.scrollNode.scrollTop = 150;
        fixture.controller.saveScrollState();
        const beforeViewportTop = fixture.viewportOffsetOf(firstMessage);
        expect(beforeViewportTop).toBe(270);

        // Unmount the 40px top spinner across the 4800/5200px page boundary.
        fixture.controller.findNodeForToken("pagination:top")!.remove();
        fixture.controller.updateHeightSync();

        // List height stays at 5200px instead of shrinking to 4800px and clamping scrollTop to 0.
        expect(fixture.itemList.style.height).toBe("5200px");
        expect(fixture.scrollNode.scrollTop).toBe(150);
        expect(fixture.viewportOffsetOf(firstMessage)).toBe(beforeViewportTop);

        // Once scrolled down far enough to absorb the 400px shrink, height reclaims seamlessly.
        fixture.scrollNode.scrollTop = 500;
        fixture.controller.saveScrollState();
        const afterScrollTop = fixture.viewportOffsetOf(firstMessage);
        fixture.controller.updateHeightSync();

        expect(fixture.itemList.style.height).toBe("4800px");
        expect(fixture.scrollNode.scrollTop).toBe(100);
        expect(fixture.viewportOffsetOf(firstMessage)).toBe(afterScrollTop);
    });

    it("does not block waitForScrollIdle=false behind an in-flight idle wait and skips stale idle writes", async () => {
        let resolveIdle!: () => void;
        let idlePromise: Promise<void> | null = new Promise<void>((resolve) => {
            resolveIdle = resolve;
        });
        const fixture = createJustifyEndFixture({
            initialRows: [
                { token: "$top", height: 200 },
                { token: "$tracked", height: 4_600 },
            ],
            viewportHeight: 666,
            getScrollIdlePromise: () => idlePromise,
        });
        fixture.controller.reset(false);
        fixture.controller.updateHeightSync();
        fixture.scrollNode.scrollTop = 0;
        fixture.controller.saveScrollState();

        // Start a waitForScrollIdle=true height update that suspends on scrollIdle.
        const deferredIdleUpdate = fixture.controller.restoreSavedScrollState({
            waitForScrollIdle: true,
        });

        // Prepend content while scrollIdle is still pending and immediately reconcile without waiting.
        fixture.itemList.prepend(fixture.makeRow("$older", 145));
        await fixture.controller.restoreSavedScrollState({ waitForScrollIdle: false });

        expect(fixture.itemList.style.height).toBe("5200px");
        expect(fixture.scrollNode.scrollTop).toBe(400);

        // User scrolls manually before the old scrollIdle resolves; stale update must not clobber scrollTop.
        fixture.scrollNode.scrollTop = 320;
        fixture.controller.saveScrollState();
        idlePromise = null;
        resolveIdle();
        await deferredIdleUpdate;

        expect(fixture.scrollNode.scrollTop).toBe(320);
    });

    it("preserves visible row position when clearing viewport anchor spacing inside a shifted viewport", () => {
        const fixture = createJustifyEndFixture({
            initialRows: [
                { token: "$first", height: 400 },
                { token: "$saved", height: 800 },
            ],
            viewportHeight: 500,
            viewportTop: 80,
        });
        fixture.controller.reset(false);
        fixture.controller.updateHeightSync();
        expect(fixture.itemList.style.height).toBe("1200px");

        // Park $first at viewportOffset=150: $first.offsetTop=0 -> leading marginTop=150px.
        const first = fixture.controller.findNodeForToken("$first")!;
        expect(fixture.controller.restoreViewportAnchor("$first", 150, "parked")).toBe(true);
        expect(fixture.itemList.style.marginTop).toBe("150px");

        // User scrolls down past the 150px leading margin so clearing marginTop won't clamp at 0.
        fixture.scrollNode.scrollTop = 250;
        const viewportOffsetBeforeRelease = fixture.viewportOffsetOf(first);
        fixture.controller.releaseViewportAnchorOnScroll();

        expect(fixture.itemList.style.marginTop).toBe("");
        expect(fixture.scrollNode.scrollTop).toBe(100);
        expect(fixture.viewportOffsetOf(first)).toBe(viewportOffsetBeforeRelease);
    });
});
