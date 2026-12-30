// @vitest-environment happy-dom

import { act, useState, type FormEvent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ColorField, NameStylePaintControls } from "./name-style-paint-controls";
import { NameStyleHoverColors } from "./name-style-hover-colors";

function mockRect(element: Element, rect: Partial<DOMRect>) {
  const fullRect: DOMRect = {
    x: rect.left ?? 0,
    y: rect.top ?? 0,
    left: rect.left ?? 0,
    top: rect.top ?? 0,
    width: rect.width ?? 200,
    height: rect.height ?? 100,
    right: (rect.left ?? 0) + (rect.width ?? 200),
    bottom: (rect.top ?? 0) + (rect.height ?? 100),
    toJSON: () => ({}),
  };
  return vi.spyOn(element, "getBoundingClientRect").mockReturnValue(fullRect);
}

function dispatchPointer(
  target: Element,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  init: PointerEventInit = {},
) {
  const event = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    pointerId: 1,
    isPrimary: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

function setNativeInputValue(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  );
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function dispatchPaste(input: HTMLInputElement, text: string) {
  const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(event, "clipboardData", {
    value: { getData: () => text },
  });
  input.dispatchEvent(event);
  return event;
}

describe("ColorField", () => {
  let container: HTMLDivElement;
  let root: Root;
  let rafQueue: Array<{ id: number; callback: FrameRequestCallback }>;
  let nextRafId: number;
  let rafSpy: ReturnType<typeof vi.spyOn>;
  let cancelRafSpy: ReturnType<typeof vi.spyOn>;

  function flushRaf() {
    const batch = rafQueue.splice(0, rafQueue.length);
    for (const entry of batch) {
      entry.callback(performance.now());
    }
  }

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    rafQueue = [];
    nextRafId = 1;
    rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback: FrameRequestCallback) => {
        const id = nextRafId++;
        rafQueue.push({ id, callback });
        return id;
      });
    cancelRafSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((id: number) => {
        rafQueue = rafQueue.filter((entry) => entry.id !== id);
      });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    rafSpy.mockRestore();
    cancelRafSpy.mockRestore();
  });

  it("renders a ColorPickerPopover trigger and zero native color inputs", async () => {
    await act(async () => {
      root.render(
        <ColorField
          color="#a78bfa"
          label="Accent color"
          onChange={vi.fn()}
          onValidity={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('input[type="color"]')).toBeNull();

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-slot="color-picker-trigger"]',
    )!;
    expect(trigger).not.toBeNull();
    expect(trigger.getAttribute("aria-label")).toBe("Accent color");

    const swatch = trigger.querySelector<HTMLSpanElement>(
      '[data-slot="color-picker-trigger-swatch"]',
    )!;
    expect(swatch).not.toBeNull();
    expect(swatch.style.backgroundColor.toUpperCase()).toBe("#A78BFA");

    // Invalid/empty prop renders the empty Palette icon rather than faking a swatch
    await act(async () => {
      root.render(
        <ColorField
          color=""
          label="Accent color"
          onChange={vi.fn()}
          onValidity={vi.fn()}
        />,
      );
    });

    expect(
      container.querySelector('[data-slot="color-picker-trigger-empty"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-slot="color-picker-trigger-swatch"]'),
    ).toBeNull();
  });

  it("does not invoke onChange during SV plane pointermove and commits once on pointerup", async () => {
    const onChange = vi.fn();
    const onValidity = vi.fn();
    const onPreviewChange = vi.fn();

    function Harness() {
      const [color, setColor] = useState("#FF0000");
      return (
        <ColorField
          color={color}
          label="Color 1"
          onChange={(next) => {
            onChange(next);
            setColor(next);
          }}
          onValidity={onValidity}
          onPreviewChange={onPreviewChange}
        />
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-slot="color-picker-trigger"]',
    )!;
    const hexInput = container.querySelector<HTMLInputElement>("input")!;

    await act(async () => {
      trigger.click();
    });

    const svPlane = document.body.querySelector<HTMLDivElement>(
      '[data-slot="color-picker-sv"]',
    )!;
    expect(svPlane).not.toBeNull();
    mockRect(svPlane, { left: 0, top: 0, width: 200, height: 100 });

    dispatchPointer(svPlane, "pointerdown", { clientX: 50, clientY: 50, pointerId: 3 });
    dispatchPointer(svPlane, "pointermove", { clientX: 100, clientY: 40, pointerId: 3 });
    dispatchPointer(svPlane, "pointermove", { clientX: 150, clientY: 20, pointerId: 3 });
    dispatchPointer(svPlane, "pointermove", { clientX: 200, clientY: 0, pointerId: 3 });
    flushRaf();

    expect(onChange).not.toHaveBeenCalled();
    expect(onPreviewChange).toHaveBeenCalled();
    const finalPreview = onPreviewChange.mock.calls.at(-1)?.[0] as string;
    expect(finalPreview).toMatch(/^#[0-9A-F]{6}$/);

    await act(async () => {
      dispatchPointer(svPlane, "pointerup", { pointerId: 3 });
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(finalPreview);
    expect(onValidity).toHaveBeenLastCalledWith(true);
    expect(onPreviewChange).toHaveBeenLastCalledWith(null);
    expect(hexInput.value).toBe(finalPreview);
  });

  it("commits preset selection from the popover and clears prior invalid input", async () => {
    const onChange = vi.fn();
    const onValidity = vi.fn();

    function Harness() {
      const [color, setColor] = useState("#A78BFA");
      return (
        <ColorField
          color={color}
          label="Color 1"
          onChange={(next) => {
            onChange(next);
            setColor(next);
          }}
          onValidity={onValidity}
        />
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });

    const hexInput = container.querySelector<HTMLInputElement>("input")!;
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-slot="color-picker-trigger"]',
    )!;

    // Enter invalid hex first
    await act(async () => {
      setNativeInputValue(hexInput, "#12");
    });
    expect(hexInput.getAttribute("aria-invalid")).toBe("true");
    expect(onValidity).toHaveBeenLastCalledWith(false);
    expect(onChange).not.toHaveBeenCalled();

    // Open popover and click a preset
    await act(async () => {
      trigger.click();
    });

    const emeraldPreset = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Emerald (#30A46C)"]',
    )!;
    expect(emeraldPreset).not.toBeNull();

    await act(async () => {
      emeraldPreset.click();
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("#30A46C");
    expect(onValidity).toHaveBeenLastCalledWith(true);
    expect(hexInput.value).toBe("#30A46C");
    expect(hexInput.getAttribute("aria-invalid")).toBe("false");
  });

  it("handles forgiving hex paste, 3-digit shorthand expansion on Enter/blur, and invalid typing", async () => {
    const onChange = vi.fn();
    const onValidity = vi.fn();
    const onFormSubmit = vi.fn((event: FormEvent) => event.preventDefault());

    function Harness() {
      const [color, setColor] = useState("#A78BFA");
      return (
        <form onSubmit={onFormSubmit}>
          <ColorField
            color={color}
            label="Color 1"
            onChange={(next) => {
              onChange(next);
              setColor(next);
            }}
            onValidity={onValidity}
          />
        </form>
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });

    const hexInput = container.querySelector<HTMLInputElement>("input")!;
    expect(hexInput.maxLength).toBe(7);

    // 1. Pasting whitespace + #-less hex (> 7 chars) normalizes before maxLength truncation
    let pasteEvent!: ClipboardEvent;
    await act(async () => {
      pasteEvent = dispatchPaste(hexInput, " 30a46c ");
    });
    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(onChange).toHaveBeenLastCalledWith("#30A46C");
    expect(onValidity).toHaveBeenLastCalledWith(true);
    expect(hexInput.value).toBe("#30A46C");
    expect(hexInput.getAttribute("aria-invalid")).toBe("false");

    // 2. Focusing and blurring an already-valid hex must not spuriously call onChange
    onChange.mockClear();
    await act(async () => {
      hexInput.focus();
      hexInput.blur();
    });
    expect(onChange).not.toHaveBeenCalled();

    // 3. Typing 3-digit shorthand stays invalid while typing, then expands on Enter without submitting form
    await act(async () => {
      hexInput.focus();
      setNativeInputValue(hexInput, "#f0a");
    });
    expect(hexInput.getAttribute("aria-invalid")).toBe("true");
    expect(onValidity).toHaveBeenLastCalledWith(false);
    expect(onChange).not.toHaveBeenCalled();

    await act(async () => {
      hexInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(onFormSubmit).not.toHaveBeenCalled();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("#FF00AA");
    expect(onValidity).toHaveBeenLastCalledWith(true);
    expect(hexInput.value).toBe("#FF00AA");
    expect(hexInput.getAttribute("aria-invalid")).toBe("false");

    // Blurring after Enter must not commit a duplicate onChange
    onChange.mockClear();
    await act(async () => {
      hexInput.blur();
    });
    expect(onChange).not.toHaveBeenCalled();

    // 4. Typing 3-digit shorthand and blurring expands and commits
    await act(async () => {
      hexInput.focus();
      setNativeInputValue(hexInput, "#0f8");
    });
    expect(hexInput.getAttribute("aria-invalid")).toBe("true");
    expect(onValidity).toHaveBeenLastCalledWith(false);
    expect(onChange).not.toHaveBeenCalled();

    await act(async () => {
      hexInput.blur();
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("#00FF88");
    expect(onValidity).toHaveBeenLastCalledWith(true);
    expect(hexInput.value).toBe("#00FF88");
    expect(hexInput.getAttribute("aria-invalid")).toBe("false");

    // 5. Typing invalid hex marks aria-invalid="true", calls onValidity(false), and stays invalid on blur
    onChange.mockClear();
    await act(async () => {
      hexInput.focus();
      setNativeInputValue(hexInput, "#zzzzzz");
    });
    expect(hexInput.getAttribute("aria-invalid")).toBe("true");
    expect(onValidity).toHaveBeenLastCalledWith(false);
    expect(onChange).not.toHaveBeenCalled();

    await act(async () => {
      hexInput.blur();
    });
    expect(hexInput.value).toBe("#zzzzzz");
    expect(hexInput.getAttribute("aria-invalid")).toBe("true");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("disables both the popover trigger and inline hex input when disabled and resets stale invalid text", async () => {
    const onChange = vi.fn();
    const onValidity = vi.fn();

    await act(async () => {
      root.render(
        <ColorField
          color="#30A46C"
          label="Color 1"
          disabled={false}
          onChange={onChange}
          onValidity={onValidity}
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-slot="color-picker-trigger"]',
    )!;
    const hexInput = container.querySelector<HTMLInputElement>("input")!;

    await act(async () => {
      setNativeInputValue(hexInput, "#12");
    });
    expect(hexInput.value).toBe("#12");
    expect(hexInput.getAttribute("aria-invalid")).toBe("true");
    expect(onValidity).toHaveBeenLastCalledWith(false);

    await act(async () => {
      root.render(
        <ColorField
          color="#30A46C"
          label="Color 1"
          disabled
          onChange={onChange}
          onValidity={onValidity}
        />,
      );
    });

    expect(trigger.disabled).toBe(true);
    expect(hexInput.disabled).toBe(true);
    expect(hexInput.value).toBe("#30A46C");
    expect(hexInput.getAttribute("aria-invalid")).toBe("false");
    expect(onValidity).toHaveBeenLastCalledWith(true);

    await act(async () => {
      trigger.click();
    });
    expect(document.body.querySelector('[data-slot="color-picker-popover"]')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("renders zero native color inputs across NameStylePaintControls and NameStyleHoverColors", async () => {
    await act(async () => {
      root.render(
        <>
          <NameStylePaintControls
            paint={{
              kind: "gradient",
              colors: ["#A78BFA", "#F472B6"],
              angle_deg: 90,
              animation: { kind: "none" },
            }}
            disabled={false}
            onChange={vi.fn()}
            onValidity={vi.fn()}
          />
          <NameStyleHoverColors
            effect="soft_glow"
            colors={["#FFB85C", "#E990DB"]}
            disabled={false}
            onChange={vi.fn()}
            onValidity={vi.fn()}
          />
        </>,
      );
    });

    expect(container.querySelector('input[type="color"]')).toBeNull();
    expect(
      container.querySelectorAll('[data-slot="color-picker-trigger"]'),
    ).toHaveLength(4);
  });
});
