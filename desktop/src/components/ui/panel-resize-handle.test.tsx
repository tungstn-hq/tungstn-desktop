// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PanelResizeHandle } from "./panel-resize-handle";

function pointerEvent(
  type: string,
  coords: { clientX?: number; clientY?: number },
): PointerEvent {
  return new PointerEvent(type, {
    bubbles: true,
    button: 0,
    isPrimary: true,
    pointerId: 1,
    clientX: coords.clientX ?? 0,
    clientY: coords.clientY ?? 0,
  });
}

describe("PanelResizeHandle", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    localStorage.clear();
  });

  function mockPanelRect(panel: HTMLElement, width: number, height = 400) {
    vi.spyOn(panel, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: width,
      bottom: height,
      width,
      height,
      toJSON: () => ({}),
    });
  }

  it("collapses a right-edge sidebar when dragged past minimum and preserves its prior width", async () => {
    localStorage.setItem("layout.testLeft", "260");
    const onCollapse = vi.fn();
    const onToggle = vi.fn();

    await act(async () => {
      root.render(
        <div data-panel="" className="relative">
          <PanelResizeHandle
            edge="right"
            min={192}
            max={304}
            storageKey="layout.testLeft"
            label="Resize left"
            onCollapse={onCollapse}
            onToggle={onToggle}
          />
        </div>,
      );
    });

    const panel = container.querySelector<HTMLElement>("[data-panel]")!;
    const handle = container.querySelector<HTMLButtonElement>("button")!;
    mockPanelRect(panel, 260);
    handle.setPointerCapture = vi.fn();
    handle.releasePointerCapture = vi.fn();
    handle.hasPointerCapture = vi.fn(() => true);

    expect(panel.style.getPropertyValue("--panel-size")).toBe("260px");

    await act(async () => {
      handle.dispatchEvent(pointerEvent("pointerdown", { clientX: 260 }));
      // Drag to 160px (32px past min=192): clamps at min without collapsing.
      handle.dispatchEvent(pointerEvent("pointermove", { clientX: 160 }));
    });

    expect(onCollapse).not.toHaveBeenCalled();
    expect(panel.style.getPropertyValue("--panel-size")).toBe("192px");

    await act(async () => {
      // Drag past collapse threshold (192 - 64 = 128).
      handle.dispatchEvent(pointerEvent("pointermove", { clientX: 120 }));
      handle.dispatchEvent(pointerEvent("pointerup", { clientX: 120 }));
      handle.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    });

    expect(onCollapse).toHaveBeenCalledTimes(1);
    expect(onToggle).not.toHaveBeenCalled();
    expect(panel.style.getPropertyValue("--panel-size")).toBe("260px");
    expect(localStorage.getItem("layout.testLeft")).toBe("260");
    expect(panel.dataset.resizing).toBeUndefined();
  });

  it("collapses a left-edge right sidebar when dragged right past minimum", async () => {
    const onCollapse = vi.fn();

    await act(async () => {
      root.render(
        <div data-panel="" className="relative">
          <PanelResizeHandle
            edge="left"
            min={288}
            max={560}
            storageKey="layout.testRight"
            label="Resize right"
            onCollapse={onCollapse}
          />
        </div>,
      );
    });

    const panel = container.querySelector<HTMLElement>("[data-panel]")!;
    const handle = container.querySelector<HTMLButtonElement>("button")!;
    mockPanelRect(panel, 340);
    handle.setPointerCapture = vi.fn();
    handle.releasePointerCapture = vi.fn();
    handle.hasPointerCapture = vi.fn(() => true);

    await act(async () => {
      handle.dispatchEvent(pointerEvent("pointerdown", { clientX: 600 }));
      // Drag right by 100px -> rawSize = 240 (< 288, > 224): does not collapse yet.
      handle.dispatchEvent(pointerEvent("pointermove", { clientX: 700 }));
    });

    expect(onCollapse).not.toHaveBeenCalled();
    expect(panel.style.getPropertyValue("--panel-size")).toBe("288px");

    await act(async () => {
      // Drag right by 120px -> rawSize = 220 (<= 288 - 64): collapses and clears unsaved inline style.
      handle.dispatchEvent(pointerEvent("pointermove", { clientX: 720 }));
    });

    expect(onCollapse).toHaveBeenCalledTimes(1);
    expect(panel.style.getPropertyValue("--panel-size")).toBe("");
    expect(localStorage.getItem("layout.testRight")).toBeNull();
  });

  it("does not collapse when dragging outward on an auto-sized compact panel smaller than min", async () => {
    const onCollapse = vi.fn();

    await act(async () => {
      root.render(
        <div data-panel="" className="relative">
          <PanelResizeHandle
            edge="bottom"
            min={92}
            max={288}
            storageKey="layout.testCompact"
            label="Resize compact"
            onCollapse={onCollapse}
          />
        </div>,
      );
    });

    const panel = container.querySelector<HTMLElement>("[data-panel]")!;
    const handle = container.querySelector<HTMLButtonElement>("button")!;
    mockPanelRect(panel, 300, 40);
    handle.setPointerCapture = vi.fn();

    await act(async () => {
      handle.dispatchEvent(pointerEvent("pointerdown", { clientY: 100 }));
      handle.dispatchEvent(pointerEvent("pointermove", { clientY: 105 }));
      handle.dispatchEvent(pointerEvent("pointerup", { clientY: 105 }));
    });

    expect(onCollapse).not.toHaveBeenCalled();
    expect(panel.style.getPropertyValue("--panel-size")).toBe("92px");
  });

  it("expands a collapsed sidebar by dragging outward without triggering post-drag click toggle", async () => {
    localStorage.setItem("layout.testExpand", "260");
    const onExpand = vi.fn();
    const onToggle = vi.fn();

    await act(async () => {
      root.render(
        <div data-panel="" className="relative">
          <PanelResizeHandle
            edge="right"
            min={192}
            max={304}
            storageKey="layout.testExpand"
            label="Toggle left"
            collapsed
            onExpand={onExpand}
            onToggle={onToggle}
          />
        </div>,
      );
    });

    const panel = container.querySelector<HTMLElement>("[data-panel]")!;
    const handle = container.querySelector<HTMLButtonElement>("button")!;
    mockPanelRect(panel, 70);
    handle.setPointerCapture = vi.fn();

    await act(async () => {
      handle.dispatchEvent(pointerEvent("pointerdown", { clientX: 70 }));
      handle.dispatchEvent(pointerEvent("pointermove", { clientX: 100 }));
      handle.dispatchEvent(pointerEvent("pointerup", { clientX: 100 }));
      handle.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    });

    expect(onExpand).toHaveBeenCalledTimes(1);
    expect(onToggle).not.toHaveBeenCalled();
    expect(panel.style.getPropertyValue("--panel-size")).toBe("260px");
    expect(localStorage.getItem("layout.testExpand")).toBe("260");
  });

  it("expands a collapsed handle on click and supports continuing to resize after drag-expanding", async () => {
    localStorage.setItem("layout.testDragFurther", "240");
    const onExpand = vi.fn();

    await act(async () => {
      root.render(
        <div data-panel="" className="relative">
          <PanelResizeHandle
            edge="left"
            min={192}
            max={304}
            storageKey="layout.testDragFurther"
            label="Expand right"
            collapsed
            onExpand={onExpand}
          />
        </div>,
      );
    });

    const panel = container.querySelector<HTMLElement>("[data-panel]")!;
    const handle = container.querySelector<HTMLButtonElement>("button")!;
    mockPanelRect(panel, 0);
    handle.setPointerCapture = vi.fn();

    // Plain click expands without dragging.
    await act(async () => {
      handle.dispatchEvent(pointerEvent("pointerdown", { clientX: 1000 }));
      handle.dispatchEvent(pointerEvent("pointerup", { clientX: 1000 }));
      handle.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    });
    expect(onExpand).toHaveBeenCalledTimes(1);

    // Dragging left past saved 240px expands and transitions into live resize to 280px.
    await act(async () => {
      handle.dispatchEvent(pointerEvent("pointerdown", { clientX: 1000 }));
      handle.dispatchEvent(pointerEvent("pointermove", { clientX: 960 }));
      handle.dispatchEvent(pointerEvent("pointermove", { clientX: 720 }));
      handle.dispatchEvent(pointerEvent("pointerup", { clientX: 720 }));
    });

    expect(onExpand).toHaveBeenCalledTimes(2);
    expect(panel.style.getPropertyValue("--panel-size")).toBe("280px");
    expect(localStorage.getItem("layout.testDragFurther")).toBe("280");
  });

  it("re-expands seamlessly when dragged back outward in the same gesture after collapsing", async () => {
    localStorage.setItem("layout.testRoundTrip", "250");
    const onCollapse = vi.fn();
    const onExpand = vi.fn();

    await act(async () => {
      root.render(
        <div data-panel="" className="relative">
          <PanelResizeHandle
            edge="right"
            min={192}
            max={304}
            storageKey="layout.testRoundTrip"
            label="Resize left"
            onCollapse={onCollapse}
            onExpand={onExpand}
          />
        </div>,
      );
    });

    const panel = container.querySelector<HTMLElement>("[data-panel]")!;
    const handle = container.querySelector<HTMLButtonElement>("button")!;
    mockPanelRect(panel, 250);
    handle.setPointerCapture = vi.fn();

    await act(async () => {
      handle.dispatchEvent(pointerEvent("pointerdown", { clientX: 250 }));
      // Collapse at rawSize = 120 <= 128.
      handle.dispatchEvent(pointerEvent("pointermove", { clientX: 120 }));
    });
    expect(onCollapse).toHaveBeenCalledTimes(1);
    expect(onExpand).not.toHaveBeenCalled();

    await act(async () => {
      // Drag back right to rawSize = 210 >= 128 + 24 -> re-expands and tracks live width.
      handle.dispatchEvent(pointerEvent("pointermove", { clientX: 210 }));
      handle.dispatchEvent(pointerEvent("pointerup", { clientX: 210 }));
    });
    expect(onExpand).toHaveBeenCalledTimes(1);
    expect(panel.style.getPropertyValue("--panel-size")).toBe("210px");
    expect(localStorage.getItem("layout.testRoundTrip")).toBe("210");
  });

  it("collapses and preserves saved width when dragging back inward after drag-expanding into live resize", async () => {
    localStorage.setItem("layout.testExpandThenCollapse", "340");
    const onCollapse = vi.fn();
    const onExpand = vi.fn();

    await act(async () => {
      root.render(
        <div data-panel="" className="relative">
          <PanelResizeHandle
            edge="left"
            min={288}
            max={560}
            storageKey="layout.testExpandThenCollapse"
            label="Expand right"
            collapsed
            onCollapse={onCollapse}
            onExpand={onExpand}
          />
        </div>,
      );
    });

    const panel = container.querySelector<HTMLElement>("[data-panel]")!;
    const handle = container.querySelector<HTMLButtonElement>("button")!;
    mockPanelRect(panel, 0);
    handle.setPointerCapture = vi.fn();

    await act(async () => {
      handle.dispatchEvent(pointerEvent("pointerdown", { clientX: 1200 }));
      handle.dispatchEvent(pointerEvent("pointermove", { clientX: 1170 }));
      handle.dispatchEvent(pointerEvent("pointermove", { clientX: 800 }));
    });

    expect(onExpand).toHaveBeenCalledTimes(1);
    expect(panel.style.getPropertyValue("--panel-size")).toBe("400px");

    await act(async () => {
      handle.dispatchEvent(pointerEvent("pointermove", { clientX: 1000 }));
      handle.dispatchEvent(pointerEvent("pointermove", { clientX: 1190 }));
      handle.dispatchEvent(pointerEvent("pointerup", { clientX: 1190 }));
    });

    expect(onCollapse).toHaveBeenCalledTimes(1);
    expect(panel.style.getPropertyValue("--panel-size")).toBe("340px");
    expect(localStorage.getItem("layout.testExpandThenCollapse")).toBe("340");
  });

  it("does not expand a collapsed rail on inward or sub-threshold drags", async () => {
    const onExpand = vi.fn();
    const onToggle = vi.fn();

    await act(async () => {
      root.render(
        <div data-panel="" className="relative">
          <PanelResizeHandle
            edge="right"
            min={192}
            max={304}
            storageKey="layout.testSubThreshold"
            label="Toggle left"
            collapsed
            onExpand={onExpand}
            onToggle={onToggle}
          />
        </div>,
      );
    });

    const panel = container.querySelector<HTMLElement>("[data-panel]")!;
    const handle = container.querySelector<HTMLButtonElement>("button")!;
    mockPanelRect(panel, 70);
    handle.setPointerCapture = vi.fn();

    // Inward drag (-15px) should not trigger expand or click toggle.
    await act(async () => {
      handle.dispatchEvent(pointerEvent("pointerdown", { clientX: 70 }));
      handle.dispatchEvent(pointerEvent("pointermove", { clientX: 55 }));
      handle.dispatchEvent(pointerEvent("pointerup", { clientX: 55 }));
      handle.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    });

    // Sub-threshold outward drag (+15px < 24px) should not trigger expand or click toggle.
    await act(async () => {
      handle.dispatchEvent(pointerEvent("pointerdown", { clientX: 70 }));
      handle.dispatchEvent(pointerEvent("pointermove", { clientX: 85 }));
      handle.dispatchEvent(pointerEvent("pointerup", { clientX: 85 }));
      handle.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    });

    expect(onExpand).not.toHaveBeenCalled();
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("clamps saved width against maxParentFraction when continuing to resize after drag-expanding", async () => {
    localStorage.setItem("layout.testParentFraction", "540");
    const onExpand = vi.fn();

    await act(async () => {
      root.render(
        <div data-parent="">
          <div data-panel="" className="relative">
            <PanelResizeHandle
              edge="left"
              min={288}
              max={560}
              maxParentFraction={0.55}
              storageKey="layout.testParentFraction"
              label="Expand right"
              collapsed
              onExpand={onExpand}
            />
          </div>
        </div>,
      );
    });

    const parent = container.querySelector<HTMLElement>("[data-parent]")!;
    const panel = container.querySelector<HTMLElement>("[data-panel]")!;
    const handle = container.querySelector<HTMLButtonElement>("button")!;
    mockPanelRect(parent, 800, 600);
    mockPanelRect(panel, 0, 600);
    handle.setPointerCapture = vi.fn();

    await act(async () => {
      handle.dispatchEvent(pointerEvent("pointerdown", { clientX: 800 }));
      handle.dispatchEvent(pointerEvent("pointermove", { clientX: 760 }));
      // 460px exceeds clamped 0.55 * 800 = 440px, engaging live resize, then drags back to 360px.
      handle.dispatchEvent(pointerEvent("pointermove", { clientX: 340 }));
      handle.dispatchEvent(pointerEvent("pointermove", { clientX: 440 }));
      handle.dispatchEvent(pointerEvent("pointerup", { clientX: 440 }));
    });

    expect(onExpand).toHaveBeenCalledTimes(1);
    expect(panel.style.getPropertyValue("--panel-size")).toBe("360px");
    expect(localStorage.getItem("layout.testParentFraction")).toBe("360");
  });

  it("centers full-edge left, right, and bottom handles over panel borders while allowing collapsed overrides", async () => {
    await act(async () => {
      root.render(
        <div>
          <div className="relative">
            <PanelResizeHandle edge="right" min={192} max={304} storageKey="layout.alignRight" label="Right edge" />
          </div>
          <div className="relative">
            <PanelResizeHandle edge="left" min={192} max={304} storageKey="layout.alignLeft" label="Left edge" />
          </div>
          <div className="relative">
            <PanelResizeHandle edge="bottom" min={92} max={288} storageKey="layout.alignBottom" label="Bottom edge" />
          </div>
          <div className="relative">
            <PanelResizeHandle
              edge="left"
              min={192}
              max={304}
              storageKey="layout.alignCollapsed"
              label="Collapsed left edge"
              collapsed
              className="-left-2 w-2 justify-end"
            />
          </div>
        </div>,
      );
    });

    const rightHandle = container.querySelector<HTMLButtonElement>('button[aria-label="Right edge"]')!;
    const leftHandle = container.querySelector<HTMLButtonElement>('button[aria-label="Left edge"]')!;
    const bottomHandle = container.querySelector<HTMLButtonElement>('button[aria-label="Bottom edge"]')!;
    const collapsedHandle = container.querySelector<HTMLButtonElement>('button[aria-label="Collapsed left edge"]')!;

    expect(rightHandle.className).toContain("-right-[7px]");
    expect(rightHandle.className).toContain("w-[13px]");
    expect(rightHandle.className).toContain("after:h-full");
    expect(rightHandle.className).toContain("after:w-[3px]");
    expect(rightHandle.className).not.toContain("after:rounded-full");

    expect(leftHandle.className).toContain("-left-[7px]");
    expect(leftHandle.className).toContain("w-[13px]");
    expect(leftHandle.className).toContain("after:h-full");
    expect(leftHandle.className).toContain("after:w-[3px]");

    expect(bottomHandle.className).toContain("-bottom-[7px]");
    expect(bottomHandle.className).toContain("h-[13px]");
    expect(bottomHandle.className).toContain("after:h-[3px]");
    expect(bottomHandle.className).toContain("after:w-full");

    expect(collapsedHandle.className).toContain("-left-2");
    expect(collapsedHandle.className).toContain("w-2");
    expect(collapsedHandle.className).toContain("justify-end");
    expect(collapsedHandle.className).not.toContain("-left-[7px]");
    expect(collapsedHandle.className).not.toContain("w-[13px]");
    expect(collapsedHandle.className).not.toContain("justify-center");
  });
});
