// @vitest-environment happy-dom

import { act, createRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ColorPickerPopover, ColorSwatchTrigger } from "./color-picker";
import { Dialog, DialogContent, DialogTitle } from "./dialog";

function mockRect(element: Element, rect: Partial<DOMRect>) {
  const { left = 0, top = 0, width = 240, height = 148 } = rect;
  return vi.spyOn(element, "getBoundingClientRect").mockReturnValue({
    x: left, y: top, left, top, width, height, right: left + width, bottom: top + height,
    toJSON: () => ({}),
  });
}

function dispatchPointer(
  target: Element,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  init: PointerEventInit = {},
) {
  const event = new PointerEvent(type, {
    bubbles: true, cancelable: true, button: 0, pointerId: 1, isPrimary: true, ...init,
  });
  target.dispatchEvent(event);
  return event;
}

function dispatchPaste(input: HTMLInputElement, text: string) {
  const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(event, "clipboardData", { value: { getData: () => text } });
  input.dispatchEvent(event);
  return event;
}

function installDeferredEyeDropper() {
  let resolveSample: ((result: { sRGBHex: string }) => void) | null = null;
  let capturedSignal: AbortSignal | undefined;
  class DeferredEyeDropper {
    open(options?: { signal?: AbortSignal }) {
      capturedSignal = options?.signal;
      return new Promise<{ sRGBHex: string }>((resolve) => { resolveSample = resolve; });
    }
  }
  setMockEyeDropper(DeferredEyeDropper);
  return {
    getSignal: () => capturedSignal,
    hasPending: () => resolveSample !== null,
    resolve: (hex: string) => resolveSample?.({ sRGBHex: hex }),
  };
}

function dispatchKeyDown(target: EventTarget, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

function setNativeInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function setMockEyeDropper(ctor: unknown) {
  Object.defineProperty(window, "EyeDropper", { value: ctor, configurable: true, writable: true });
}

function querySlot<T extends Element = HTMLElement>(slot: string, scope: ParentNode = document.body): T | null {
  return scope.querySelector<T>(`[data-slot='${slot}']`);
}

describe("ColorSwatchTrigger", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("renders a muted Palette icon when unset or invalid and never fakes a swatch", async () => {
    const buttonRef = createRef<HTMLButtonElement>();

    await act(async () => {
      root.render(
        <>
          <ColorSwatchTrigger ref={buttonRef} color={null} aria-label="Unset" />
          <ColorSwatchTrigger color="" aria-label="Empty" />
          <ColorSwatchTrigger color="not-hex" aria-label="Invalid" />
        </>,
      );
    });

    expect(buttonRef.current).toBeInstanceOf(HTMLButtonElement);
    const triggers = container.querySelectorAll<HTMLButtonElement>("[data-slot='color-picker-trigger']");
    expect(triggers).toHaveLength(3);
    for (const trigger of triggers) {
      expect(querySlot("color-picker-trigger-empty", trigger)).not.toBeNull();
      expect(querySlot("color-picker-trigger-swatch", trigger)).toBeNull();
    }
  });

  it("renders a centered swatch fill with forcedColorAdjust none only on the fill when set", async () => {
    await act(async () => {
      root.render(<ColorSwatchTrigger color="#30a46c" aria-label="Emerald" />);
    });

    const trigger = querySlot<HTMLButtonElement>("color-picker-trigger", container)!;
    const swatch = querySlot<HTMLSpanElement>("color-picker-trigger-swatch", trigger)!;

    expect(swatch).not.toBeNull();
    expect(querySlot("color-picker-trigger-empty", trigger)).toBeNull();
    expect(swatch.style.backgroundColor.toUpperCase()).toBe("#30A46C");
    expect(swatch.style.getPropertyValue("forced-color-adjust")).toBe("none");
    expect(trigger.style.getPropertyValue("forced-color-adjust")).toBe("");
  });
});

describe("ColorPickerPopover", () => {
  let container: HTMLDivElement;
  let root: Root;
  let rafQueue: Array<{ id: number; callback: FrameRequestCallback }>;
  let nextRafId: number;
  let rafSpy: ReturnType<typeof vi.spyOn>;
  let cancelRafSpy: ReturnType<typeof vi.spyOn>;
  const originalEyeDropper = (window as Window & { EyeDropper?: unknown }).EyeDropper;

  function flushRaf() {
    for (const entry of rafQueue.splice(0, rafQueue.length)) {
      entry.callback(performance.now());
    }
  }

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    rafQueue = [];
    nextRafId = 1;
    rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      const id = nextRafId++;
      rafQueue.push({ id, callback });
      return id;
    });
    cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      rafQueue = rafQueue.filter((entry) => entry.id !== id);
    });

    Reflect.deleteProperty(window, "EyeDropper");
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    rafSpy.mockRestore();
    cancelRafSpy.mockRestore();
    if (originalEyeDropper === undefined) Reflect.deleteProperty(window, "EyeDropper");
    else setMockEyeDropper(originalEyeDropper);
  });

  it("drags SV plane at 120fps with coalesced RAF, zero parent re-renders, cached rect, and single commit on pointerup", async () => {
    const onChange = vi.fn();
    const onPreviewChange = vi.fn();
    let parentRenderCount = 0;

    function Harness() {
      parentRenderCount += 1;
      const [color, setColor] = useState<string | null>("#30A46C");
      return (
        <ColorPickerPopover
          open
          value={color}
          onChange={(next) => { onChange(next); setColor(next); }}
          onPreviewChange={onPreviewChange}
        />
      );
    }

    await act(async () => { root.render(<Harness />); });

    const svPlane = querySlot<HTMLDivElement>("color-picker-sv")!;
    const svFill = querySlot<HTMLDivElement>("color-picker-sv-fill", svPlane)!;
    const svThumb = querySlot<HTMLDivElement>("color-picker-sv-thumb")!;
    const hexInput = querySlot<HTMLInputElement>("color-picker-hex")!;
    expect(svPlane.className).not.toContain("overflow-hidden");
    expect(svFill.className).toContain("overflow-hidden");
    expect(svFill.className).toContain("rounded-xl");
    expect(svThumb.style.getPropertyValue("forced-color-adjust")).toBe("none");
    const rectSpy = mockRect(svPlane, { left: 10, top: 20, width: 200, height: 100 });
    vi.spyOn(svPlane, "setPointerCapture").mockImplementation(() => {
      throw new Error("Unsupported in happy-dom");
    });

    const rendersBeforeDrag = parentRenderCount;

    // pointerdown at (50% saturation, 50% value)
    dispatchPointer(svPlane, "pointerdown", { clientX: 110, clientY: 70, pointerId: 7 });
    expect(rectSpy).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
    expect(onPreviewChange).toHaveBeenCalledTimes(1);
    expect(parentRenderCount).toBe(rendersBeforeDrag);

    // Fire multiple pointermove events before the next RAF frame — must coalesce into 1 RAF
    const rafCallsBeforeMove = rafSpy.mock.calls.length;
    dispatchPointer(svPlane, "pointermove", { clientX: 130, clientY: 60, pointerId: 7 });
    dispatchPointer(svPlane, "pointermove", { clientX: 170, clientY: 40, pointerId: 7 });
    dispatchPointer(svPlane, "pointermove", { clientX: 210, clientY: 20, pointerId: 7 });
    expect(rafSpy.mock.calls.length - rafCallsBeforeMove).toBe(1);
    expect(onChange).not.toHaveBeenCalled();
    expect(parentRenderCount).toBe(rendersBeforeDrag);

    // Flush the single coalesced RAF — updates DOM refs directly with zero React re-renders
    flushRaf();
    expect(rectSpy).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
    expect(onPreviewChange).toHaveBeenCalledTimes(2);
    expect(parentRenderCount).toBe(rendersBeforeDrag);

    const previewHex = onPreviewChange.mock.calls[1]?.[0] as string;
    expect(previewHex).toMatch(/^#[0-9A-F]{6}$/);
    expect(hexInput.value).toBe(previewHex);
    expect(svThumb.style.transform).toContain("translate3d(");

    // Release commits once and clears preview with null
    await act(async () => { dispatchPointer(svPlane, "pointerup", { pointerId: 7 }); });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(previewHex);
    expect(onPreviewChange).toHaveBeenLastCalledWith(null);
  });

  it("drags Hue rail via --cp-hue without re-rendering and preserves hue across black/white SV drags", async () => {
    const onChange = vi.fn();
    const onPreviewChange = vi.fn();
    let parentRenderCount = 0;

    function Harness() {
      parentRenderCount += 1;
      const [color, setColor] = useState<string | null>("#FF0000");
      return (
        <ColorPickerPopover
          open
          value={color}
          onChange={(next) => { onChange(next); setColor(next); }}
          onPreviewChange={onPreviewChange}
        />
      );
    }

    await act(async () => { root.render(<Harness />); });

    const hueRail = querySlot<HTMLDivElement>("color-picker-hue")!;
    const hueThumb = querySlot<HTMLDivElement>("color-picker-hue-thumb")!;
    const svPlane = querySlot<HTMLDivElement>("color-picker-sv")!;
    const rootContainer = svPlane.parentElement!;

    mockRect(hueRail, { left: 0, top: 0, width: 360, height: 14 });
    mockRect(svPlane, { left: 0, top: 0, width: 200, height: 100 });

    const rendersBeforeHueDrag = parentRenderCount;

    // Drag hue to 180° (pure cyan #00FFFF)
    dispatchPointer(hueRail, "pointerdown", { clientX: 120, clientY: 7, pointerId: 2 });
    dispatchPointer(hueRail, "pointermove", { clientX: 180, clientY: 7, pointerId: 2 });
    flushRaf();

    expect(parentRenderCount).toBe(rendersBeforeHueDrag);
    expect(onChange).not.toHaveBeenCalled();
    expect(rootContainer.style.getPropertyValue("--cp-hue")).toBe("180");
    expect(hueThumb.style.transform).toContain("translate3d(");
    expect(onPreviewChange).toHaveBeenLastCalledWith("#00FFFF");

    // Finish with pointercancel — still commits final color and clears preview
    await act(async () => { dispatchPointer(hueRail, "pointercancel", { pointerId: 2 }); });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith("#00FFFF");
    expect(onPreviewChange).toHaveBeenLastCalledWith(null);

    // Drag SV to pure white (s=0, v=100) — hue must remain 180°, not snap to 0°
    dispatchPointer(svPlane, "pointerdown", { clientX: 0, clientY: 0, pointerId: 3 });
    await act(async () => { dispatchPointer(svPlane, "pointerup", { pointerId: 3 }); });

    expect(onChange).toHaveBeenLastCalledWith("#FFFFFF");
    expect(rootContainer.style.getPropertyValue("--cp-hue")).toBe("180");
    expect(hueRail.getAttribute("aria-valuenow")).toBe("180");

    // Drag SV to pure black (v=0) — hue must still remain 180°
    dispatchPointer(svPlane, "pointerdown", { clientX: 100, clientY: 100, pointerId: 4 });
    await act(async () => { dispatchPointer(svPlane, "pointerup", { pointerId: 4 }); });

    expect(onChange).toHaveBeenLastCalledWith("#000000");
    expect(rootContainer.style.getPropertyValue("--cp-hue")).toBe("180");
    expect(hueRail.getAttribute("aria-valuenow")).toBe("180");
  });

  it("flushes pending pointermove coordinates on pointerup and cleans up active drag on popover close", async () => {
    const onChange = vi.fn();
    const onPreviewChange = vi.fn();

    await act(async () => {
      root.render(
        <ColorPickerPopover open value="#FF0000" onChange={onChange} onPreviewChange={onPreviewChange} />,
      );
    });

    const hueRail = querySlot<HTMLDivElement>("color-picker-hue")!;
    mockRect(hueRail, { left: 0, top: 0, width: 360, height: 14 });

    // Move to 240° (blue) and release BEFORE RAF fires
    dispatchPointer(hueRail, "pointerdown", { clientX: 0, clientY: 7, pointerId: 5 });
    dispatchPointer(hueRail, "pointermove", { clientX: 240, clientY: 7, pointerId: 5 });
    await act(async () => { dispatchPointer(hueRail, "pointerup", { pointerId: 5 }); });

    expect(cancelRafSpy).toHaveBeenCalled();
    expect(onChange).toHaveBeenCalledWith("#0000FF");
    expect(onPreviewChange).toHaveBeenLastCalledWith(null);

    // Start a second drag and close the popover mid-drag — cancels RAF and clears preview without committing
    onChange.mockClear();
    onPreviewChange.mockClear();

    dispatchPointer(hueRail, "pointerdown", { clientX: 60, clientY: 7, pointerId: 6 });
    dispatchPointer(hueRail, "pointermove", { clientX: 120, clientY: 7, pointerId: 6 });
    expect(onPreviewChange).toHaveBeenCalledWith("#FFFF00");

    await act(async () => {
      root.render(
        <ColorPickerPopover open={false} value="#FF0000" onChange={onChange} onPreviewChange={onPreviewChange} />,
      );
    });

    expect(onChange).not.toHaveBeenCalled();
    expect(onPreviewChange).toHaveBeenLastCalledWith(null);
  });

  it("renders presets with accessible names and aria-pressed and commits on click", async () => {
    const onChange = vi.fn();

    function Harness() {
      const [color, setColor] = useState<string | null>(null);
      return (
        <ColorPickerPopover
          open
          value={color}
          onChange={(next) => { onChange(next); setColor(next); }}
        />
      );
    }

    await act(async () => { root.render(<Harness />); });

    const presets = document.body.querySelectorAll<HTMLButtonElement>("[data-slot='color-picker-preset']");
    expect(presets).toHaveLength(16);
    for (const preset of presets) {
      expect(preset.getAttribute("aria-pressed")).toBe("false");
    }

    const skyPreset = document.body.querySelector<HTMLButtonElement>("button[aria-label='Sky (#3B82F6)']")!;
    expect(skyPreset).not.toBeNull();

    await act(async () => { skyPreset.click(); });

    expect(onChange).toHaveBeenCalledWith("#3B82F6");
    expect(skyPreset.getAttribute("aria-pressed")).toBe("true");
    expect(skyPreset.querySelector("svg")).not.toBeNull();
  });

  it("omits malformed preset hex values so they cannot render or emit via onChange", async () => {
    const onChange = vi.fn();

    await act(async () => {
      root.render(
        <ColorPickerPopover
          open
          value="#30A46C"
          onChange={onChange}
          presets={[
            { hex: "javascript:alert(1)", label: "Bad" },
            { hex: "not-a-color", label: "Broken" },
            { hex: "#3b82f6", label: "Sky" },
          ]}
        />,
      );
    });

    const presets = document.body.querySelectorAll<HTMLButtonElement>("[data-slot='color-picker-preset']");
    expect(presets).toHaveLength(1);
    expect(presets[0]?.getAttribute("aria-label")).toBe("Sky (#3B82F6)");
    expect(document.body.querySelector("button[aria-label*='Bad']")).toBeNull();
    expect(document.body.querySelector("button[aria-label*='Broken']")).toBeNull();

    await act(async () => { presets[0]!.click(); });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("#3B82F6");
  });

  it("supports forgiving hex typing, 3-digit expansion on Enter/blur, invalid revert, and paste before maxLength truncation", async () => {
    const onChange = vi.fn();
    const onFormSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());

    function Harness() {
      const [color, setColor] = useState<string | null>("#30A46C");
      return (
        <form onSubmit={onFormSubmit}>
          <ColorPickerPopover
            open
            value={color}
            onChange={(next) => { onChange(next); setColor(next); }}
          />
        </form>
      );
    }

    await act(async () => { root.render(<Harness />); });

    const hexInput = querySlot<HTMLInputElement>("color-picker-hex")!;
    expect(hexInput.value).toBe("#30A46C");
    expect(hexInput.maxLength).toBe(7);

    // Paste with leading/trailing whitespace and missing # (length > 7) must not truncate
    let pasteEvent!: ClipboardEvent;
    await act(async () => { pasteEvent = dispatchPaste(hexInput, "   12a594   "); });
    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(onChange).toHaveBeenLastCalledWith("#12A594");
    expect(hexInput.value).toBe("#12A594");

    // Paste 3-digit shorthand with whitespace
    await act(async () => { dispatchPaste(hexInput, "  #f0a  "); });
    expect(onChange).toHaveBeenLastCalledWith("#FF00AA");
    expect(hexInput.value).toBe("#FF00AA");

    // Typing valid 6-digit hex commits immediately
    await act(async () => { hexInput.focus(); setNativeInputValue(hexInput, "#3b82f6"); });
    expect(onChange).toHaveBeenLastCalledWith("#3B82F6");
    expect(hexInput.getAttribute("aria-invalid")).toBe("false");

    // Typing 3-digit shorthand + Enter expands & commits without submitting enclosing form
    onChange.mockClear();
    await act(async () => { setNativeInputValue(hexInput, "#0f8"); });
    expect(onChange).not.toHaveBeenCalled();
    expect(hexInput.getAttribute("aria-invalid")).toBe("false");

    await act(async () => { dispatchKeyDown(hexInput, "Enter"); });
    expect(onChange).toHaveBeenCalledWith("#00FF88");
    expect(hexInput.value).toBe("#00FF88");
    expect(onFormSubmit).not.toHaveBeenCalled();

    // Typing missing-# 6-digit hex and blurring normalizes & commits
    onChange.mockClear();
    await act(async () => { setNativeInputValue(hexInput, "e5484d"); });
    expect(onChange).not.toHaveBeenCalled();
    await act(async () => { hexInput.blur(); });
    expect(onChange).toHaveBeenCalledWith("#E5484D");
    expect(hexInput.value).toBe("#E5484D");

    // Typing invalid partial marks aria-invalid="true"; blurring reverts cleanly
    onChange.mockClear();
    await act(async () => { hexInput.focus(); setNativeInputValue(hexInput, "#12"); });
    expect(hexInput.getAttribute("aria-invalid")).toBe("true");
    expect(onChange).not.toHaveBeenCalled();

    await act(async () => { hexInput.blur(); });
    expect(hexInput.value).toBe("#E5484D");
    expect(hexInput.getAttribute("aria-invalid")).toBe("false");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("navigates SV plane and Hue rail via keyboard Arrows, Shift+Arrows, Home, and End", async () => {
    const onChange = vi.fn();

    function Harness() {
      const [color, setColor] = useState<string | null>("#804040"); // h=0, s=50, v≈50.2
      return (
        <ColorPickerPopover
          open
          value={color}
          onChange={(next) => { onChange(next); setColor(next); }}
        />
      );
    }

    await act(async () => { root.render(<Harness />); });

    const svPlane = querySlot<HTMLDivElement>("color-picker-sv")!;
    const hueRail = querySlot<HTMLDivElement>("color-picker-hue")!;

    expect(svPlane.getAttribute("role")).toBe("slider");
    expect(svPlane.getAttribute("tabindex")).toBe("0");
    expect(svPlane.getAttribute("aria-roledescription")).toBe("2D color picker");
    expect(svPlane.getAttribute("aria-valuetext")).toContain("Saturation");

    expect(hueRail.getAttribute("role")).toBe("slider");
    expect(hueRail.getAttribute("tabindex")).toBe("0");
    expect(hueRail.getAttribute("aria-valuemin")).toBe("0");
    expect(hueRail.getAttribute("aria-valuemax")).toBe("360");

    // SV ArrowRight (+2% saturation) and Shift+ArrowUp (+10% value)
    const initialS = Number(svPlane.getAttribute("aria-valuenow"));
    await act(async () => { dispatchKeyDown(svPlane, "ArrowRight"); });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(Number(svPlane.getAttribute("aria-valuenow"))).toBe(initialS + 2);

    await act(async () => { dispatchKeyDown(svPlane, "ArrowLeft", { shiftKey: true }); });
    expect(Number(svPlane.getAttribute("aria-valuenow"))).toBe(initialS - 8);

    const beforeUp = svPlane.getAttribute("aria-valuetext");
    await act(async () => { dispatchKeyDown(svPlane, "ArrowUp", { shiftKey: true }); });
    expect(svPlane.getAttribute("aria-valuetext")).not.toBe(beforeUp);

    await act(async () => { dispatchKeyDown(svPlane, "ArrowDown"); });
    expect(onChange).toHaveBeenCalledTimes(4);

    // Hue ArrowRight (+3°), Shift+ArrowRight (+15°), End (360°), Home (0°)
    onChange.mockClear();
    await act(async () => { dispatchKeyDown(hueRail, "ArrowRight"); });
    expect(hueRail.getAttribute("aria-valuenow")).toBe("3");
    expect(onChange).toHaveBeenCalledTimes(1);

    await act(async () => { dispatchKeyDown(hueRail, "ArrowRight", { shiftKey: true }); });
    expect(hueRail.getAttribute("aria-valuenow")).toBe("18");

    await act(async () => { dispatchKeyDown(hueRail, "ArrowLeft"); });
    expect(hueRail.getAttribute("aria-valuenow")).toBe("15");

    await act(async () => { dispatchKeyDown(hueRail, "End"); });
    expect(hueRail.getAttribute("aria-valuenow")).toBe("360");

    await act(async () => { dispatchKeyDown(hueRail, "Home"); });
    expect(hueRail.getAttribute("aria-valuenow")).toBe("0");
  });

  it("hides EyeDropper when unsupported, commits picked color when supported, and ignores malformed results or AbortError", async () => {
    const onChange = vi.fn();

    await act(async () => { root.render(<ColorPickerPopover open value="#30A46C" onChange={onChange} />); });
    expect(querySlot("color-picker-eyedropper")).toBeNull();

    // Stub EyeDropper returning a lowercase hex color
    const openMock = vi.fn().mockResolvedValue({ sRGBHex: "#8b5cf6" });
    class MockEyeDropper {
      open = openMock;
    }
    setMockEyeDropper(MockEyeDropper);

    await act(async () => { root.render(<ColorPickerPopover open value="#30A46C" onChange={onChange} />); });

    const eyeDropperBtn = querySlot<HTMLButtonElement>("color-picker-eyedropper")!;
    expect(eyeDropperBtn).not.toBeNull();

    await act(async () => { eyeDropperBtn.click(); await Promise.resolve(); });
    expect(openMock).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("#8B5CF6");

    // Non-string sRGBHex must be ignored without throwing or calling onChange
    onChange.mockClear();
    openMock.mockResolvedValueOnce({ sRGBHex: null });
    await act(async () => { eyeDropperBtn.click(); await Promise.resolve(); });
    expect(onChange).not.toHaveBeenCalled();

    // AbortError must be silently ignored without calling onChange
    openMock.mockRejectedValueOnce(new DOMException("User canceled", "AbortError"));
    await act(async () => { eyeDropperBtn.click(); await Promise.resolve(); });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("aborts pending EyeDropper and ignores late resolution when unmounted", async () => {
    const onChange = vi.fn();
    const deferred = installDeferredEyeDropper();

    await act(async () => { root.render(<ColorPickerPopover open value="#30A46C" onChange={onChange} />); });

    const eyeDropperBtn = querySlot<HTMLButtonElement>("color-picker-eyedropper")!;
    await act(async () => { eyeDropperBtn.click(); });
    expect(deferred.hasPending()).toBe(true);
    expect(deferred.getSignal()?.aborted).toBe(false);

    await act(async () => { root.unmount(); });
    expect(deferred.getSignal()?.aborted).toBe(true);

    await act(async () => {
      deferred.resolve("#12A594");
      await Promise.resolve();
    });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("supports uncontrolled and controlled open, footerNote slot, and Escape isolation inside a Dialog", async () => {
    const onChange = vi.fn();
    const onParentKeyDown = vi.fn();

    // 1. Uncontrolled + footerNote + Escape does not propagate to parent wrapper
    await act(async () => {
      root.render(
        <div onKeyDown={onParentKeyDown}>
          <ColorPickerPopover
            value="#30A46C"
            onChange={onChange}
            ariaLabel="Pick accent color"
            footerNote="Chat usernames auto-adjust slightly for contrast."
          />
        </div>,
      );
    });

    const trigger = querySlot<HTMLButtonElement>("color-picker-trigger", container)!;
    expect(trigger.getAttribute("aria-label")).toBe("Pick accent color");
    expect(querySlot("color-picker-popover")).toBeNull();

    await act(async () => { trigger.focus(); trigger.click(); });

    const popover = querySlot("color-picker-popover")!;
    expect(popover).not.toBeNull();
    expect(popover.className).toContain("z-[60]");
    expect(popover.className).toContain("w-[264px]");
    expect(querySlot("color-picker-footer-note", popover)?.textContent).toBe(
      "Chat usernames auto-adjust slightly for contrast.",
    );

    const svPlane = querySlot<HTMLDivElement>("color-picker-sv", popover)!;
    await act(async () => { svPlane.focus(); dispatchKeyDown(svPlane, "Escape"); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(querySlot("color-picker-popover")).toBeNull();
    expect(onParentKeyDown).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);

    // 2. Controlled open + Escape inside a Radix Dialog closes ONLY the popover
    const onDialogOpenChange = vi.fn();
    const onPopoverOpenChange = vi.fn();

    function DialogHarness() {
      const [dialogOpen, setDialogOpen] = useState(true);
      const [popoverOpen, setPopoverOpen] = useState(false);

      return (
        <Dialog open={dialogOpen} onOpenChange={(next) => { onDialogOpenChange(next); setDialogOpen(next); }}>
          <DialogContent>
            <DialogTitle>Edit role</DialogTitle>
            <ColorPickerPopover
              value="#3B82F6"
              open={popoverOpen}
              onOpenChange={(next) => { onPopoverOpenChange(next); setPopoverOpen(next); }}
              onChange={onChange}
              ariaLabel="Role color"
            />
          </DialogContent>
        </Dialog>
      );
    }

    await act(async () => { root.render(<DialogHarness />); });

    const dialogTrigger = document.body.querySelector<HTMLButtonElement>("button[aria-label='Role color']")!;
    await act(async () => { dialogTrigger.focus(); dialogTrigger.click(); });

    expect(onPopoverOpenChange).toHaveBeenCalledWith(true);
    const dialogPopover = querySlot("color-picker-popover")!;
    expect(dialogPopover).not.toBeNull();
    expect(querySlot("color-picker-footer-note", dialogPopover)).toBeNull();

    const dialogSv = querySlot<HTMLDivElement>("color-picker-sv", dialogPopover)!;
    await act(async () => { dialogSv.focus(); dispatchKeyDown(dialogSv, "Escape"); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(onPopoverOpenChange).toHaveBeenLastCalledWith(false);
    expect(querySlot("color-picker-popover")).toBeNull();
    expect(onDialogOpenChange).not.toHaveBeenCalled();
    expect(document.body.querySelector("[role='dialog']")).not.toBeNull();
    expect(document.activeElement).toBe(dialogTrigger);
  });

  it("prevents opening while disabled and supports custom trigger via asChild", async () => {
    const onChange = vi.fn();
    const onOpenChange = vi.fn();

    await act(async () => {
      root.render(
        <ColorPickerPopover
          value="#30A46C"
          disabled
          onChange={onChange}
          onOpenChange={onOpenChange}
          trigger={<button type="button" data-testid="custom-trigger">Custom</button>}
        />,
      );
    });

    const customTrigger = container.querySelector<HTMLButtonElement>("[data-testid='custom-trigger']")!;
    expect(customTrigger.disabled).toBe(true);

    await act(async () => { customTrigger.click(); });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(querySlot("color-picker-popover")).toBeNull();
  });

  it("does not spuriously commit fallbackColor when focusing and blurring hex input without editing", async () => {
    const onChange = vi.fn();

    await act(async () => {
      root.render(<ColorPickerPopover open value={null} fallbackColor="#30A46C" onChange={onChange} />);
    });

    const hexInput = querySlot<HTMLInputElement>("color-picker-hex")!;
    expect(hexInput.value).toBe("#30A46C");

    await act(async () => { hexInput.focus(); hexInput.blur(); });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("closes and clears preview without committing when disabled becomes true mid-drag", async () => {
    const onChange = vi.fn();
    const onPreviewChange = vi.fn();

    await act(async () => {
      root.render(
        <ColorPickerPopover open value="#FF0000" onChange={onChange} onPreviewChange={onPreviewChange} />,
      );
    });

    const hueRail = querySlot<HTMLDivElement>("color-picker-hue")!;
    mockRect(hueRail, { left: 0, top: 0, width: 360, height: 14 });

    dispatchPointer(hueRail, "pointerdown", { clientX: 120, clientY: 7, pointerId: 9 });
    expect(onPreviewChange).toHaveBeenLastCalledWith("#00FF00");

    await act(async () => {
      root.render(
        <ColorPickerPopover open disabled value="#FF0000" onChange={onChange} onPreviewChange={onPreviewChange} />,
      );
    });

    expect(querySlot("color-picker-popover")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    expect(onPreviewChange).toHaveBeenLastCalledWith(null);
  });

  it("prevents outside pointerdown dismissal while EyeDropper is actively sampling", async () => {
    const onChange = vi.fn();
    const deferred = installDeferredEyeDropper();

    await act(async () => {
      root.render(
        <div>
          <button type="button" data-testid="outside-target">Outside</button>
          <ColorPickerPopover value="#30A46C" onChange={onChange} />
        </div>,
      );
    });

    const trigger = querySlot<HTMLButtonElement>("color-picker-trigger", container)!;
    const outsideTarget = container.querySelector<HTMLButtonElement>("[data-testid='outside-target']")!;

    await act(async () => { trigger.click(); });
    // Wait for Radix DismissableLayer's setTimeout(..., 0) to attach its document pointerdown listener.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    const eyeDropperBtn = querySlot<HTMLButtonElement>("color-picker-eyedropper")!;
    expect(eyeDropperBtn).not.toBeNull();

    // Start EyeDropper sampling (promise still pending)
    await act(async () => { eyeDropperBtn.click(); });
    expect(deferred.hasPending()).toBe(true);
    expect(deferred.getSignal()?.aborted).toBe(false);

    // Outside pointerdown + click while EyeDropper is active must NOT close popover or abort signal
    await act(async () => {
      dispatchPointer(outsideTarget, "pointerdown", { clientX: 1, clientY: 1, pointerId: 11, button: 0 });
      outsideTarget.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      dispatchPointer(outsideTarget, "pointerdown", { clientX: 1, clientY: 1, pointerId: 12, button: 2 });
    });

    expect(querySlot("color-picker-popover")).not.toBeNull();
    expect(deferred.getSignal()?.aborted).toBe(false);

    // Completing EyeDropper commits sampled color
    await act(async () => {
      deferred.resolve("#12a594");
      await Promise.resolve();
    });
    expect(onChange).toHaveBeenCalledWith("#12A594");

    // Once EyeDropper has settled, outside pointerdown + click closes the popover normally
    await act(async () => {
      dispatchPointer(outsideTarget, "pointerdown", { clientX: 1, clientY: 1, pointerId: 13, button: 0 });
      outsideTarget.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(querySlot("color-picker-popover")).toBeNull();
  });
});
