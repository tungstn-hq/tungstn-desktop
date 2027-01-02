// @vitest-environment happy-dom

import React, { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureVisibleAnchor, restoreVisibleAnchor } from "./scroll-panel-anchors";
import {
  isUnfillMarkerSafelyOutsideViewport,
  ScrollPanel,
  scrollDeltaForAnchorTop,
} from "./scroll-panel";

interface ScrollPanelFillInternals {
  maybeFill: (depth: number, backwards: boolean) => Promise<void>;
  restoreActiveVisibleAnchor: (reason: string) => void;
  restoreSavedScrollState: (options: { waitForScrollIdle: boolean }) => Promise<void>;
  saveScrollState: () => void;
  syncResizeObservedRows: () => void;
  unfillController: {
    check: (backwards: boolean) => void;
  };
  updateActiveVisibleAnchor: () => void;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("isUnfillMarkerSafelyOutsideViewport", () => {
  it("rejects older markers that are visible or near the viewport", () => {
    expect(isUnfillMarkerSafelyOutsideViewport({
      backwards: true,
      guardPx: 1000,
      markerBottom: 99,
      markerTop: 40,
      viewportBottom: 700,
      viewportTop: 100,
    })).toBe(false);

    expect(isUnfillMarkerSafelyOutsideViewport({
      backwards: true,
      guardPx: 1000,
      markerBottom: -800,
      markerTop: -860,
      viewportBottom: 700,
      viewportTop: 100,
    })).toBe(false);
  });

  it("allows older markers only when they are safely above the viewport", () => {
    expect(isUnfillMarkerSafelyOutsideViewport({
      backwards: true,
      guardPx: 1000,
      markerBottom: -900,
      markerTop: -960,
      viewportBottom: 700,
      viewportTop: 100,
    })).toBe(true);
  });

  it("rejects newer markers that are visible or near the viewport", () => {
    expect(isUnfillMarkerSafelyOutsideViewport({
      backwards: false,
      guardPx: 1000,
      markerBottom: 760,
      markerTop: 701,
      viewportBottom: 700,
      viewportTop: 100,
    })).toBe(false);

    expect(isUnfillMarkerSafelyOutsideViewport({
      backwards: false,
      guardPx: 1000,
      markerBottom: 1650,
      markerTop: 1640,
      viewportBottom: 700,
      viewportTop: 100,
    })).toBe(false);
  });

  it("allows newer markers only when they are safely below the viewport", () => {
    expect(isUnfillMarkerSafelyOutsideViewport({
      backwards: false,
      guardPx: 1000,
      markerBottom: 1760,
      markerTop: 1700,
      viewportBottom: 700,
      viewportTop: 100,
    })).toBe(true);
  });
});

describe("scrollDeltaForAnchorTop", () => {
  it("returns the scroll correction needed to keep an anchor at the same viewport top", () => {
    expect(scrollDeltaForAnchorTop({
      anchorTop: 240,
      currentTop: 410,
    })).toBe(170);

    expect(scrollDeltaForAnchorTop({
      anchorTop: 240,
      currentTop: 120,
    })).toBe(-120);
  });

  it("ignores sub-pixel anchor drift", () => {
    expect(scrollDeltaForAnchorTop({
      anchorTop: 240,
      currentTop: 240.5,
      epsilonPx: 1,
    })).toBe(0);
  });
});

describe("ScrollPanel fill preservation", () => {
  it.each([
    { backwards: false, renderReason: "append-render", unfillBackwards: true },
    { backwards: true, renderReason: "prepend-render", unfillBackwards: false },
  ])(
    "preserves the viewport around a $renderReason fill before scheduling unfill",
    async ({ backwards, renderReason, unfillBackwards }) => {
      vi.useFakeTimers();
      vi.stubGlobal("window", {
        clearTimeout: globalThis.clearTimeout,
        setTimeout: globalThis.setTimeout,
      });

      const calls: string[] = [];
      const panel = new ScrollPanel({
        onFillRequest: async (requestBackwards) => {
          calls.push(`fill:${requestBackwards}`);
          return false;
        },
        startAtBottom: false,
      }) as unknown as ScrollPanelFillInternals;

      vi.spyOn(panel, "saveScrollState").mockImplementation(() => calls.push("save"));
      vi.spyOn(panel, "updateActiveVisibleAnchor").mockImplementation(() => calls.push("capture"));
      vi.spyOn(panel, "syncResizeObservedRows").mockImplementation(() => calls.push("sync"));
      vi.spyOn(panel, "restoreSavedScrollState").mockImplementation(async () => {
        calls.push("restore-height");
      });
      vi.spyOn(panel, "restoreActiveVisibleAnchor").mockImplementation((reason) => {
        calls.push(`restore-anchor:${reason}`);
      });
      vi.spyOn(panel.unfillController, "check").mockImplementation((requestBackwards) => {
        calls.push(`unfill:${requestBackwards}`);
      });

      const fillPromise = panel.maybeFill(0, backwards);
      await vi.advanceTimersByTimeAsync(1);
      await fillPromise;

      expect(calls).toEqual([
        "save",
        "capture",
        `fill:${backwards}`,
        "sync",
        "restore-height",
        `restore-anchor:${renderReason}`,
        "save",
        `unfill:${unfillBackwards}`,
      ]);
    },
  );
});

interface RowSpec {
  height: number;
  token: string;
}

function createMountedScrollPanelFixture({
  fillEnabled = true,
  onFillRequest,
  onFillStateSettled,
  onViewportReady,
  rows: initialRows,
  startAtBottom = false,
  stickyBottom = true,
  viewportHeight = 666,
  viewportTop = 0,
}: {
  fillEnabled?: boolean;
  onFillRequest?: (
    backwards: boolean,
    context?: import("./scroll-panel-types").ScrollPanelFillRequestContext,
  ) => Promise<boolean> | boolean;
  onFillStateSettled?: () => void;
  onViewportReady?: () => void;
  rows: RowSpec[];
  startAtBottom?: boolean;
  stickyBottom?: boolean;
  viewportHeight?: number;
  viewportTop?: number;
}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  const panelRef = createRef<ScrollPanel>();

  let resizeCallback: ((entries: Array<{ target: Element }>) => void) | null = null;
  const observedResizeTargets = new Set<Element>();
  vi.stubGlobal("ResizeObserver", class {
    public constructor(callback: (entries: Array<{ target: Element }>) => void) {
      resizeCallback = callback;
    }
    public observe(target: Element): void {
      observedResizeTargets.add(target);
    }
    public unobserve(target: Element): void {
      observedResizeTargets.delete(target);
    }
    public disconnect(): void {
      observedResizeTargets.clear();
    }
  });

  const frameCallbacks = new Map<number, FrameRequestCallback>();
  let nextFrameId = 0;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    const id = ++nextFrameId;
    frameCallbacks.set(id, callback);
    return id;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    frameCallbacks.delete(id);
  });

  let currentRows = initialRows;
  let currentViewportTop = viewportTop;
  let scrollTop = 0;
  const rowHeightsByToken = new Map<string, number>();

  const syncRowHeightsMap = (rows: RowSpec[]) => {
    rowHeightsByToken.clear();
    for (const row of rows) {
      rowHeightsByToken.set(row.token, row.height);
    }
  };
  syncRowHeightsMap(initialRows);

  const getItemList = () => container.querySelector<HTMLOListElement>("ol")!;
  const getScrollNode = () => panelRef.current!.getScrollNode()!;

  const totalContentHeight = (): number => {
    const list = getItemList();
    let total = 0;
    for (const child of list.children) {
      const token = (child as HTMLElement).dataset.scrollTokens ?? "";
      total += rowHeightsByToken.get(token) ?? 0;
    }
    return total;
  };

  const currentListHeight = (): number => {
    const explicit = Number.parseFloat(getItemList().style.height);
    return Number.isFinite(explicit) && explicit > 0 ? explicit : totalContentHeight();
  };

  const offsetTopForElement = (target: HTMLElement): number => {
    const list = getItemList();
    const children = Array.from(list.children) as HTMLElement[];
    const index = children.indexOf(target);
    if (index === -1) return 0;
    let sumFromHere = 0;
    for (let i = index; i < children.length; i += 1) {
      const token = children[i]!.dataset.scrollTokens ?? "";
      sumFromHere += rowHeightsByToken.get(token) ?? 0;
    }
    return currentListHeight() - sumFromHere;
  };

  const wireDomGeometry = () => {
    const scrollNode = getScrollNode();
    const itemList = getItemList();
    Object.defineProperties(itemList, {
      clientHeight: { configurable: true, get: currentListHeight },
    });
    Object.defineProperties(scrollNode, {
      clientHeight: { configurable: true, get: () => viewportHeight },
      scrollHeight: {
        configurable: true,
        get: () => Math.max(viewportHeight, currentListHeight()),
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

    for (const child of itemList.children) {
      const element = child as HTMLElement;
      Object.defineProperties(element, {
        clientHeight: {
          configurable: true,
          get: () => rowHeightsByToken.get(element.dataset.scrollTokens ?? "") ?? 0,
        },
        offsetTop: {
          configurable: true,
          get: () => offsetTopForElement(element),
        },
      });
      element.getBoundingClientRect = () => {
        const top = currentViewportTop + offsetTopForElement(element) - scrollTop;
        const height = rowHeightsByToken.get(element.dataset.scrollTokens ?? "") ?? 0;
        return new DOMRect(0, top, 720, height);
      };
    }
  };

  const renderRows = (rows: RowSpec[], extraProps: Partial<React.ComponentProps<typeof ScrollPanel>> = {}) => {
    currentRows = rows;
    syncRowHeightsMap(rows);
    act(() => {
      root.render(
        React.createElement(
          ScrollPanel,
          {
            ref: panelRef,
            fillEnabled,
            onFillRequest,
            onFillStateSettled,
            onViewportReady,
            startAtBottom,
            stickyBottom,
            ...extraProps,
          },
          rows.map((row) =>
            React.createElement("li", {
              key: row.token,
              "data-scroll-tokens": row.token,
              "data-timeline-remote-event-id": row.token,
            }),
          ),
        ),
      );
    });
    wireDomGeometry();
  };

  renderRows(currentRows);

  const rerenderWithLayoutBeforeCommit = (
    rows: RowSpec[],
    extraProps: Partial<React.ComponentProps<typeof ScrollPanel>> = {},
  ) => {
    // Update the height map before React commits so componentDidUpdate reads
    // accurate post-commit flex-col justify-end geometry synchronously.
    currentRows = rows;
    syncRowHeightsMap(rows);

    const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    const originalOffsetTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetTop");
    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;

    const clientHeightSpy = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      if (this.parentElement === getItemList()) {
        return rowHeightsByToken.get(this.dataset.scrollTokens ?? "") ?? 0;
      }
      return originalClientHeight?.get?.call(this) ?? 0;
    });
    const offsetTopSpy = vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
      if (this.parentElement === getItemList()) {
        return offsetTopForElement(this);
      }
      return originalOffsetTop?.get?.call(this) ?? 0;
    });
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.parentElement === getItemList()) {
        const top = currentViewportTop + offsetTopForElement(this) - scrollTop;
        const height = rowHeightsByToken.get(this.dataset.scrollTokens ?? "") ?? 0;
        return new DOMRect(0, top, 720, height);
      }
      return originalGetBoundingClientRect.call(this);
    });

    try {
      act(() => {
        root.render(
          React.createElement(
            ScrollPanel,
            {
              ref: panelRef,
              fillEnabled,
              onFillRequest,
              onFillStateSettled,
              onViewportReady,
              startAtBottom,
              stickyBottom,
              ...extraProps,
            },
            rows.map((row) =>
              React.createElement("li", {
                key: row.token,
                "data-scroll-tokens": row.token,
                "data-timeline-remote-event-id": row.token,
              }),
            ),
          ),
        );
      });
      wireDomGeometry();
    } finally {
      clientHeightSpy.mockRestore();
      offsetTopSpy.mockRestore();
      rectSpy.mockRestore();
    }
  };

  return {
    cleanup: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
    findRow: (token: string) =>
      getItemList().querySelector<HTMLElement>(`[data-scroll-tokens="${token}"]`)!,
    flushFrames: async (iterations = 1) => {
      for (let i = 0; i < iterations; i += 1) {
        await act(async () => {
          await Promise.resolve();
          const callbacks = Array.from(frameCallbacks.values());
          frameCallbacks.clear();
          for (const cb of callbacks) cb(0);
          await vi.advanceTimersByTimeAsync(1);
        });
      }
    },
    getItemList,
    getPanel: () => panelRef.current!,
    getScrollNode,
    notifyResize: (targets: Element[]) => {
      act(() => {
        resizeCallback?.(targets.map((target) => ({ target })));
      });
    },
    rerenderWithLayoutBeforeCommit,
    setRowHeight: (token: string, height: number) => {
      rowHeightsByToken.set(token, height);
    },
    setViewportTop: (next: number) => {
      currentViewportTop = next;
    },
    viewportOffsetOf: (token: string) => {
      const row = getItemList().querySelector<HTMLElement>(`[data-scroll-tokens="${token}"]`)!;
      return row.getBoundingClientRect().top - getScrollNode().getBoundingClientRect().top;
    },
  };
}

describe("ScrollPanel viewport mechanics", () => {
  it("expands list height on ResizeObserver row expansion while scrolled up without clamping to 0 or stalling backfill", async () => {
    vi.useFakeTimers();
    const onFillRequest = vi.fn().mockResolvedValue(false);
    const fixture = createMountedScrollPanelFixture({
      fillEnabled: true,
      onFillRequest,
      rows: [
        { token: "$oldest", height: 500 },
        { token: "$anchor", height: 300 },
        { token: "$expanding-preview", height: 200 },
        { token: "$tracked", height: 3_700 },
      ],
      startAtBottom: false,
      viewportHeight: 666,
    });
    try {
      const scrollNode = fixture.getScrollNode();
      const itemList = fixture.getItemList();
      // Initial layout: contentHeight=4700 -> listHeight=4800, firstTile.offsetTop=100, $anchor.offsetTop=600.
      itemList.style.height = "4800px";
      scrollNode.scrollTop = 450;
      act(() => {
        scrollNode.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      expect(fixture.viewportOffsetOf("$anchor")).toBe(150);

      // Expand rows between $anchor and $tracked by +1,344px (4 YouTube LinkPreviews).
      // Before ResizeObserver reconciles height, firstTile overflows upward to -1244px!
      fixture.setRowHeight("$expanding-preview", 1_544);
      expect(fixture.findRow("$oldest").offsetTop).toBe(-1_244);

      fixture.notifyResize([fixture.findRow("$expanding-preview")]);

      // List height grew BEFORE restoring anchor, so scrollTop adjusted smoothly instead of clamping to 0.
      expect(itemList.style.height).toBe("6400px");
      expect(fixture.findRow("$oldest").offsetTop).toBe(356);
      expect(scrollNode.scrollTop).toBe(706);
      expect(fixture.viewportOffsetOf("$anchor")).toBe(150);

      // Scrolling near top triggers backward pagination cleanly (not stalled).
      onFillRequest.mockClear();
      scrollNode.scrollTop = 400;
      act(() => {
        scrollNode.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      await vi.advanceTimersByTimeAsync(2);
      expect(onFillRequest).toHaveBeenCalledWith(true, expect.objectContaining({ backwards: true }));
    } finally {
      await fixture.cleanup();
    }
  });

  it("reconciles negative firstTile.offsetTop in checkFillState and never lets negative offsetTop suppress backfill", async () => {
    vi.useFakeTimers();
    const onFillRequest = vi.fn().mockResolvedValue(false);
    const fixture = createMountedScrollPanelFixture({
      fillEnabled: true,
      onFillRequest,
      rows: [
        { token: "$oldest", height: 600 },
        { token: "$body", height: 4_600 },
      ],
      startAtBottom: false,
      viewportHeight: 666,
    });
    try {
      const scrollNode = fixture.getScrollNode();
      const itemList = fixture.getItemList();
      // Simulate un-reconciled upward overflow where firstTile.offsetTop is -400 at scrollTop=0.
      itemList.style.height = "4800px";
      scrollNode.scrollTop = 0;
      expect(fixture.findRow("$oldest").offsetTop).toBe(-400);

      const checkPromise = fixture.getPanel().checkFillState();
      await vi.advanceTimersByTimeAsync(2);
      await checkPromise;

      expect(itemList.style.height).toBe("5200px");
      expect(fixture.findRow("$oldest").offsetTop).toBe(0);
      expect(onFillRequest).toHaveBeenCalledWith(true, expect.objectContaining({ backwards: true }));

      // Even if firstTile.offsetTop remains deeply negative at scrollTop=0 (e.g. clipped above
      // scrollTop=0 without height growth), Math.max(0, firstTile.offsetTop) never stalls backfill.
      onFillRequest.mockClear();
      fixture.getPanel().resetScrollState();
      Object.defineProperty(fixture.findRow("$oldest"), "offsetTop", {
        configurable: true,
        get: () => -1_114,
      });
      Object.defineProperty(fixture.findRow("$body"), "offsetTop", {
        configurable: true,
        get: () => 100,
      });
      Object.defineProperty(fixture.findRow("$body"), "clientHeight", {
        configurable: true,
        get: () => 3_500,
      });
      scrollNode.scrollTop = 0;
      const secondCheck = fixture.getPanel().checkFillState();
      await vi.advanceTimersByTimeAsync(2);
      await secondCheck;
      expect(onFillRequest).toHaveBeenCalledWith(true, expect.objectContaining({ backwards: true }));
    } finally {
      await fixture.cleanup();
    }
  });

  it("reconciles height synchronously in componentDidUpdate on bottom unfill before paint so scroll cannot corrupt pixelOffset", async () => {
    vi.useFakeTimers();
    const onFillRequest = vi.fn().mockResolvedValue(false);
    const fixture = createMountedScrollPanelFixture({
      fillEnabled: true,
      onFillRequest,
      rows: [
        { token: "$older", height: 1_800 },
        { token: "$visible-anchor", height: 300 },
        { token: "$tracked", height: 2_900 },
        { token: "$unfilled-bottom", height: 6_800 },
      ],
      startAtBottom: false,
      viewportHeight: 666,
    });
    try {
      const scrollNode = fixture.getScrollNode();
      const itemList = fixture.getItemList();
      itemList.style.height = "12000px";
      scrollNode.scrollTop = 1_800;
      act(() => {
        scrollNode.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      await vi.advanceTimersByTimeAsync(2);
      onFillRequest.mockClear();

      const anchorTopBeforeUnfill = fixture.viewportOffsetOf("$visible-anchor");
      expect(anchorTopBeforeUnfill).toBe(200);

      // Simulate bottom unfill removing 6,800px of rows WITHOUT flushing rAF yet!
      fixture.rerenderWithLayoutBeforeCommit([
        { token: "$older", height: 1_800 },
        { token: "$visible-anchor", height: 300 },
        { token: "$tracked", height: 2_900 },
      ]);

      // Height and scrollTop are ALREADY reconciled synchronously before browser paint!
      expect(itemList.style.height).toBe("5200px");
      expect(scrollNode.scrollTop).toBe(1_800);
      expect(fixture.viewportOffsetOf("$visible-anchor")).toBe(anchorTopBeforeUnfill);
      // checkFillState remains deferred post-paint (not synchronous inside componentDidUpdate).
      expect(onFillRequest).not.toHaveBeenCalled();

      // A scroll event firing before rAF saves valid state instead of corrupting pixelOffset.
      act(() => {
        scrollNode.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      expect(fixture.getPanel().getScrollState().pixelOffset).toBeGreaterThan(0);
      expect(scrollNode.scrollTop).toBe(1_800);

      // Post-paint rAF runs fill check without disturbing the restored scroll position.
      await fixture.flushFrames(2);
      expect(scrollNode.scrollTop).toBe(1_800);
      expect(fixture.viewportOffsetOf("$visible-anchor")).toBe(anchorTopBeforeUnfill);
    } finally {
      await fixture.cleanup();
    }
  });

  it("keeps captureVisibleAnchor and restoreVisibleAnchor invariant to scroll container top shifts", () => {
    const scrollNode = document.createElement("div");
    const itemList = document.createElement("ol");
    const row = document.createElement("li");
    row.dataset.scrollTokens = "$anchor";
    row.dataset.timelineRemoteEventId = "$anchor";
    itemList.appendChild(row);
    scrollNode.appendChild(itemList);

    let viewportTop = 60;
    let rowRelativeTop = 140;
    let scrollTop = 300;
    Object.defineProperty(scrollNode, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    scrollNode.getBoundingClientRect = () => new DOMRect(0, viewportTop, 720, 600);
    row.getBoundingClientRect = () => new DOMRect(0, viewportTop + rowRelativeTop, 720, 48);

    const anchor = captureVisibleAnchor(scrollNode, itemList);
    expect(anchor).toEqual({ scrollToken: "$anchor", top: 140 });

    // A banner mounts above the timeline, shifting viewport.top by +48px without moving content inside the viewport.
    viewportTop = 108;
    const saveScrollState = vi.fn();
    restoreVisibleAnchor({
      anchor,
      clearActiveVisibleAnchor: vi.fn(),
      findNodeForToken: () => row,
      reason: "viewport-shift",
      saveScrollState,
      scrollNode,
    });
    expect(scrollTop).toBe(300);

    // An actual +75px content shift inside the viewport adjusts scrollTop by +75px.
    rowRelativeTop = 215;
    restoreVisibleAnchor({
      anchor,
      clearActiveVisibleAnchor: vi.fn(),
      findNodeForToken: () => row,
      reason: "row-shift",
      saveScrollState,
      scrollNode,
    });
    expect(scrollTop).toBe(375);
  });

  it("recovers from onFillRequest errors via try/finally so checkFillState is never permanently wedged", async () => {
    vi.useFakeTimers();
    let attempt = 0;
    const onFillRequest = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("transient pagination failure");
      }
      return false;
    });
    const fixture = createMountedScrollPanelFixture({
      fillEnabled: true,
      onFillRequest,
      rows: [
        { token: "$oldest", height: 200 },
        { token: "$rest", height: 3_000 },
      ],
      startAtBottom: false,
      viewportHeight: 666,
    });
    try {
      const scrollNode = fixture.getScrollNode();
      const itemList = fixture.getItemList();
      itemList.style.height = "3200px";
      scrollNode.scrollTop = 0;

      const firstPromise = fixture.getPanel().checkFillState();
      const firstRejection = expect(firstPromise).rejects.toThrow("transient pagination failure");
      await vi.advanceTimersByTimeAsync(2);
      await firstRejection;

      // Subsequent fill requests still run cleanly (isFilling was reset in finally).
      const secondPromise = fixture.getPanel().checkFillState();
      await vi.advanceTimersByTimeAsync(2);
      await secondPromise;

      expect(onFillRequest).toHaveBeenCalledTimes(2);
      expect(onFillRequest).toHaveBeenNthCalledWith(1, true, expect.objectContaining({ backwards: true }));
      expect(onFillRequest).toHaveBeenNthCalledWith(2, true, expect.objectContaining({ backwards: true }));
    } finally {
      await fixture.cleanup();
    }
  });

  it("preserves the active fill lock on re-entrant checkFillState calls during props-update fills and queues one follow-up", async () => {
    vi.useFakeTimers();
    let resolveFirstFill!: (value: boolean) => void;
    let callCount = 0;
    const onFillRequest = vi.fn((backwards: boolean) => {
      if (!backwards) return Promise.resolve(false);
      callCount += 1;
      if (callCount === 1) {
        return new Promise<boolean>((resolve) => {
          resolveFirstFill = resolve;
        });
      }
      return Promise.resolve(false);
    });
    const onFillStateSettled = vi.fn();
    const fixture = createMountedScrollPanelFixture({
      fillEnabled: true,
      onFillRequest,
      onFillStateSettled,
      rows: [
        { token: "$oldest", height: 200 },
        { token: "$rest", height: 3_000 },
      ],
      startAtBottom: false,
      viewportHeight: 666,
    });
    try {
      const scrollNode = fixture.getScrollNode();
      const itemList = fixture.getItemList();
      itemList.style.height = "3200px";
      scrollNode.scrollTop = 0;

      // Start an in-flight fill triggered from a props update.
      const propsUpdateFill = fixture.getPanel().checkFillState(0, true);
      await vi.advanceTimersByTimeAsync(2);
      expect(onFillRequest).toHaveBeenCalledTimes(1);
      expect(onFillStateSettled).not.toHaveBeenCalled();

      // Re-entrant scroll check arrives while props-update fill is still active.
      // It must NOT break the lock, call onFillRequest concurrently, or fire onFillStateSettled early.
      await fixture.getPanel().checkFillState(0, false);
      expect(onFillRequest).toHaveBeenCalledTimes(1);
      expect(onFillStateSettled).not.toHaveBeenCalled();

      // Complete the first fill; the queued follow-up check runs once afterward, then settles.
      resolveFirstFill(false);
      await vi.advanceTimersByTimeAsync(5);
      await propsUpdateFill;

      expect(onFillRequest).toHaveBeenCalledTimes(2);
      expect(onFillStateSettled).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.cleanup();
    }
  });

  it("tags fill triggers as initial until settled, then distinguishes scroll, update, manual, and generation reset", async () => {
    vi.useFakeTimers();
    const contexts: Array<{ backwards: boolean; depth: number; trigger: string } | undefined> = [];
    let continueOnce = true;
    const onFillRequest = vi.fn(async (backwards: boolean, context?: { backwards: boolean; depth: number; trigger: string }) => {
      if (!backwards) return false;
      contexts.push(context);
      if (continueOnce && context?.depth === 0 && context.trigger === "initial") {
        continueOnce = false;
        return true;
      }
      return false;
    });
    const onFillStateSettled = vi.fn();
    const fixture = createMountedScrollPanelFixture({
      fillEnabled: true,
      onFillRequest,
      onFillStateSettled,
      rows: [
        { token: "$oldest", height: 200 },
        { token: "$rest", height: 3_000 },
      ],
      startAtBottom: false,
      viewportHeight: 666,
    });
    try {
      const scrollNode = fixture.getScrollNode();
      const itemList = fixture.getItemList();
      itemList.style.height = "3200px";
      scrollNode.scrollTop = 0;

      // Initial mount fill and its recursive continuation both carry trigger="initial".
      await fixture.flushFrames(3);
      await vi.advanceTimersByTimeAsync(2);
      await fixture.flushFrames(3);
      await vi.advanceTimersByTimeAsync(2);

      expect(contexts).toEqual([
        { backwards: true, depth: 0, trigger: "initial" },
        { backwards: true, depth: 1, trigger: "initial" },
      ]);
      expect(onFillStateSettled).toHaveBeenCalledTimes(1);

      // Once settled, component updates tag "update", scroll tags "scroll", and requestFill tags "manual".
      contexts.length = 0;
      const updateCheck = fixture.getPanel().checkFillState(0, "update");
      await vi.advanceTimersByTimeAsync(2);
      await updateCheck;
      expect(contexts).toEqual([{ backwards: true, depth: 0, trigger: "update" }]);

      contexts.length = 0;
      act(() => {
        scrollNode.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      await vi.advanceTimersByTimeAsync(2);
      expect(contexts).toEqual([{ backwards: true, depth: 0, trigger: "scroll" }]);

      contexts.length = 0;
      const manual = fixture.getPanel().requestFill(true);
      await vi.advanceTimersByTimeAsync(2);
      await manual;
      expect(contexts).toEqual([{ backwards: true, depth: 0, trigger: "manual" }]);

      // Changing presentationGeneration resets initial settlement so the next fill is "initial" again.
      contexts.length = 0;
      fixture.rerenderWithLayoutBeforeCommit(
        [
          { token: "$oldest", height: 200 },
          { token: "$rest", height: 3_000 },
        ],
        { presentationGeneration: 2 },
      );
      await fixture.flushFrames(3);
      await vi.advanceTimersByTimeAsync(2);
      expect(contexts[0]).toEqual({ backwards: true, depth: 0, trigger: "initial" });
    } finally {
      await fixture.cleanup();
    }
  });

  it("fires onViewportReady at >= 1x viewport while keeping trigger='initial' for 1x-2x lookahead until onFillStateSettled", async () => {
    vi.useFakeTimers();
    let resolveLookahead!: (value: boolean) => void;
    const triggers: string[] = [];
    const onFillRequest = vi.fn((backwards: boolean, context?: { trigger: string }) => {
      if (!backwards) return Promise.resolve(false);
      triggers.push(context?.trigger ?? "missing");
      if (triggers.length === 1) {
        return new Promise<boolean>((resolve) => {
          resolveLookahead = resolve;
        });
      }
      return Promise.resolve(false);
    });
    const onViewportReady = vi.fn();
    const onFillStateSettled = vi.fn();
    const fixture = createMountedScrollPanelFixture({
      fillEnabled: true,
      onFillRequest,
      onFillStateSettled,
      onViewportReady,
      rows: [
        { token: "$older", height: 400 },
        { token: "$latest", height: 400 },
      ],
      startAtBottom: true,
      viewportHeight: 600,
    });
    try {
      await fixture.flushFrames(2);
      await vi.advanceTimersByTimeAsync(2);

      // 800px >= 600px (1x viewport) reveals immediately while 1x-2x lookahead is still in flight.
      expect(onViewportReady).toHaveBeenCalledTimes(1);
      expect(onFillStateSettled).not.toHaveBeenCalled();
      expect(triggers).toEqual(["initial"]);

      // Recursive continuation after early reveal must STILL carry trigger="initial" so MAX_INITIAL_FILL_PAGES stays enforced.
      resolveLookahead(true);
      await fixture.flushFrames(3);
      await vi.advanceTimersByTimeAsync(2);

      expect(triggers).toEqual(["initial", "initial"]);
      expect(onViewportReady).toHaveBeenCalledTimes(1);
      expect(onFillStateSettled).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.cleanup();
    }
  });

  it("holds onViewportReady while content is < 1x viewport until pagination fills >= 1x, then reveals before lookahead finishes", async () => {
    vi.useFakeTimers();
    let resolvePage1!: (value: boolean) => void;
    let resolvePage2!: (value: boolean) => void;
    const triggers: string[] = [];
    const onFillRequest = vi.fn((backwards: boolean, context?: { trigger: string }) => {
      if (!backwards) return Promise.resolve(false);
      triggers.push(context?.trigger ?? "missing");
      if (triggers.length === 1) {
        return new Promise<boolean>((resolve) => {
          resolvePage1 = resolve;
        });
      }
      if (triggers.length === 2) {
        return new Promise<boolean>((resolve) => {
          resolvePage2 = resolve;
        });
      }
      return Promise.resolve(false);
    });
    const onViewportReady = vi.fn();
    const onFillStateSettled = vi.fn();
    const fixture = createMountedScrollPanelFixture({
      fillEnabled: true,
      onFillRequest,
      onFillStateSettled,
      onViewportReady,
      rows: [{ token: "$latest", height: 200 }],
      startAtBottom: true,
      viewportHeight: 600,
    });
    try {
      await fixture.flushFrames(2);
      await vi.advanceTimersByTimeAsync(2);

      // 200px < 600px: stays hidden while page 1 is loading.
      expect(onViewportReady).not.toHaveBeenCalled();
      expect(onFillStateSettled).not.toHaveBeenCalled();
      expect(triggers).toEqual(["initial"]);

      // Page 1 commits 700px total (>= 1x viewport, < 2x viewport = 1200px): reveals synchronously on commit!
      fixture.rerenderWithLayoutBeforeCommit([
        { token: "$page1", height: 500 },
        { token: "$latest", height: 200 },
      ]);
      expect(onViewportReady).toHaveBeenCalledTimes(1);
      expect(onFillStateSettled).not.toHaveBeenCalled();

      // Page 2 lookahead STILL gets trigger="initial".
      resolvePage1(true);
      await fixture.flushFrames(3);
      await vi.advanceTimersByTimeAsync(2);
      expect(triggers).toEqual(["initial", "initial"]);
      expect(onFillStateSettled).not.toHaveBeenCalled();

      resolvePage2(false);
      await fixture.flushFrames(2);
      await vi.advanceTimersByTimeAsync(2);

      expect(onViewportReady).toHaveBeenCalledTimes(1);
      expect(onFillStateSettled).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.cleanup();
    }
  });
});
