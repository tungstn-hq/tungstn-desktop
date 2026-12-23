// @vitest-environment happy-dom

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Sortable,
  SortableContent,
  SortableItem,
  SortableItemHandle,
  SortableOverlay,
} from "./sortable";

describe("Sortable pointer and keyboard interaction", () => {
  let container: HTMLDivElement;
  let root: Root;
  const onValueChange = vi.fn();
  const onNavigate = vi.fn();

  function Fixture({ disabled = false }: { disabled?: boolean }) {
    const [items, setItems] = useState(["Alpha", "Beta", "Gamma"]);
    return (
      <Sortable
        value={items}
        modifiers={[]}
        onValueChange={(next) => {
          onValueChange(next);
          setItems(next);
        }}
      >
        <SortableContent>
          {items.map((item) => (
            <SortableItem key={item} value={item} data-item={item} asHandle="pointer" disabled={disabled}>
              <button type="button" onClick={() => onNavigate(item)}>
                <span>{item}</span>
              </button>
              <SortableItemHandle aria-label={`Reorder ${item}`} />
            </SortableItem>
          ))}
        </SortableContent>
        <SortableOverlay dropAnimation={null}>
          {({ value }) => <div data-drag-preview>{String(value)}</div>}
        </SortableOverlay>
      </Sortable>
    );
  }

  beforeEach(async () => {
    onValueChange.mockReset();
    onNavigate.mockReset();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-drag-preview")) return new DOMRect(0, 0, 44, 44);
      const item = this.closest<HTMLElement>("[data-item]");
      const items = Array.from(container.querySelectorAll("[data-item]"));
      return item
        ? new DOMRect(0, items.indexOf(item) * 60, 44, 44)
        : new DOMRect(0, 0, 44, 180);
    });
    await act(async () => { root.render(<Fixture />); });
    container.querySelector<HTMLElement>('[aria-label="Reorder Alpha"]')!.focus();
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    // Pointer sensors briefly retain their click guard after dropping.
    await new Promise((resolve) => setTimeout(resolve, 50));
    container.remove();
    vi.restoreAllMocks();
  });

  async function press(code: string) {
    const event = new KeyboardEvent("keydown", {
      code,
      key: code === "Space" ? " " : code,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      document.activeElement!.dispatchEvent(event);
      // The sensor installs its document key listener on the next task.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return event;
  }

  async function mouse(target: EventTarget, type: string, y: number) {
    await act(async () => {
      target.dispatchEvent(new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: type === "mouseup" ? 0 : 1,
        clientX: 22,
        clientY: y,
      }));
    });
  }

  it("drags from inside the destination after the threshold without navigating on drop", async () => {
    const destination = container.querySelector<HTMLButtonElement>('[data-item="Alpha"] button')!;
    const icon = destination.querySelector("span")!;
    destination.focus();
    await mouse(icon, "mousedown", 22);
    await mouse(document, "mousemove", 26);
    expect(document.querySelector("[data-drag-preview]")).toBeNull();

    await mouse(document, "mousemove", 32);
    expect(document.querySelector("[data-drag-preview]")?.textContent).toBe("Alpha");
    await mouse(document, "mousemove", 82);
    await act(async () => {
      document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 22, clientY: 82 }));
      destination.click();
    });

    expect(onValueChange).toHaveBeenCalledExactlyOnceWith(["Beta", "Alpha", "Gamma"]);
    expect(onNavigate).not.toHaveBeenCalled();
    expect(document.querySelector("[data-drag-preview]")).toBeNull();
    expect(document.activeElement).toBe(destination);
  });

  it.each(["Space", "Enter"])("leaves %s on the destination available for navigation", async (key) => {
    const destination = container.querySelector<HTMLButtonElement>('[data-item="Alpha"] button')!;
    destination.focus();
    const activation = await press(key);

    expect(activation.defaultPrevented).toBe(false);
    expect(document.querySelector("[data-drag-preview]")).toBeNull();
    await act(async () => destination.click());
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith("Alpha");
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it("does not drag disabled items and keeps their destinations clickable", async () => {
    await act(async () => root.render(<Fixture disabled />));
    const destination = container.querySelector<HTMLButtonElement>('[data-item="Alpha"] button')!;
    await mouse(destination, "mousedown", 22);
    await mouse(document, "mousemove", 82);
    await mouse(document, "mouseup", 82);
    await act(async () => destination.click());

    expect(document.querySelector("[data-drag-preview]")).toBeNull();
    expect(onValueChange).not.toHaveBeenCalled();
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith("Alpha");
  });

  it.each(["Space", "Enter"])("commits a keyboard reorder with %s and clears the preview", async (key) => {
    const activation = await press(key);
    expect(activation.defaultPrevented).toBe(true);
    expect(document.querySelector("[data-drag-preview]")?.textContent).toBe("Alpha");

    await press("ArrowDown");
    await press(key);

    expect(onValueChange).toHaveBeenCalledExactlyOnceWith(["Beta", "Alpha", "Gamma"]);
    expect(Array.from(container.querySelectorAll<HTMLElement>("[data-item]")).map((item) => item.dataset.item))
      .toEqual(["Beta", "Alpha", "Gamma"]);
    expect(document.querySelector("[data-drag-preview]")).toBeNull();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Reorder Alpha");
  });

  it("cancels a keyboard reorder without changing the order or leaving a preview", async () => {
    await press("Space");
    expect(document.querySelector("[data-drag-preview]")).not.toBeNull();
    await press("ArrowDown");
    await press("Escape");

    expect(onValueChange).not.toHaveBeenCalled();
    expect(Array.from(container.querySelectorAll<HTMLElement>("[data-item]")).map((item) => item.dataset.item))
      .toEqual(["Alpha", "Beta", "Gamma"]);
    expect(document.querySelector("[data-drag-preview]")).toBeNull();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Reorder Alpha");
  });
});
