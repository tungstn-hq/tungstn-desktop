// @vitest-environment happy-dom

import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Button } from "./button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import { SimpleTooltip } from "./tooltip";

describe("SimpleTooltip", () => {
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

  it("shows on keyboard focus and dismisses with Escape without moving focus", async () => {
    const ref = createRef<HTMLButtonElement>();
    const onClick = vi.fn();
    await act(async () => root.render(
      <SimpleTooltip content="Download">
        <Button ref={ref} aria-label="Download" onClick={onClick}>↓</Button>
      </SimpleTooltip>,
    ));

    const button = ref.current!;
    expect(container.children).toHaveLength(1);
    expect(container.firstElementChild).toBe(button);
    expect(button.hasAttribute("title")).toBe(false);

    await act(async () => button.focus());
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("Download");
    expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toBe("Download");

    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true,
    })));
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(document.activeElement).toBe(button);
    await act(async () => button.click());
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("shows on mouse hover and closes on pointer leave", async () => {
    await act(async () => root.render(
      <SimpleTooltip content="Sending"><span aria-label="Sending">●</span></SimpleTooltip>,
    ));
    const target = container.querySelector("span")!;
    await act(async () => {
      target.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("Sending");
    await act(async () => target.dispatchEvent(new PointerEvent("pointerout", {
      bubbles: true, pointerType: "mouse", relatedTarget: document.body,
    })));
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  it("preserves menu trigger attributes, ref, selection, and focus return", async () => {
    const ref = createRef<HTMLButtonElement>();
    const onSelect = vi.fn();
    await act(async () => root.render(
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild ref={ref}>
          <SimpleTooltip content="Camera options">
            <Button aria-label="Camera options">Camera</Button>
          </SimpleTooltip>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem onSelect={onSelect}>Change settings</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    ));

    const button = ref.current!;
    expect(button).toBe(container.querySelector("button"));
    expect(button.getAttribute("aria-haspopup")).toBe("menu");
    await act(async () => button.focus());
    expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
    await act(async () => button.dispatchEvent(new PointerEvent("pointerdown", {
      button: 0, bubbles: true, cancelable: true, pointerType: "mouse",
    })));
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    await act(async () => document.querySelector<HTMLElement>('[role="menuitem"]')!.click());
    expect(onSelect).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(document.activeElement).toBe(button));
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });

  it("preserves popover activation through a slotted tooltip", async () => {
    const onClick = vi.fn();
    await act(async () => root.render(
      <Popover>
        <PopoverTrigger asChild>
          <SimpleTooltip content="Volume">
            <Button aria-label="Volume" onClick={onClick}>Volume</Button>
          </SimpleTooltip>
        </PopoverTrigger>
        <PopoverContent><button type="button">Adjust volume</button></PopoverContent>
      </Popover>,
    ));
    const button = container.querySelector("button")!;
    await act(async () => button.click());
    expect(onClick).toHaveBeenCalledOnce();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Adjust volume");
  });

  it("keeps disabled actions disabled", async () => {
    const onClick = vi.fn();
    await act(async () => root.render(
      <SimpleTooltip content="Send"><Button aria-label="Send" disabled onClick={onClick}>Send</Button></SimpleTooltip>,
    ));
    const button = container.querySelector("button")!;
    await act(async () => { button.focus(); button.click(); });
    expect(button.disabled).toBe(true);
    expect(onClick).not.toHaveBeenCalled();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });
});
