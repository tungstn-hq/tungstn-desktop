// @vitest-environment happy-dom

import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Button, buttonVariants } from "./button";

describe("Button", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("keeps semantic destructive styling in shared variants", () => {
    expect(buttonVariants({ variant: "destructive" })).toContain("bg-destructive");
    expect(buttonVariants({ variant: "destructive-secondary" })).toContain("bg-secondary");
    expect(buttonVariants({ variant: "destructive-secondary" })).toContain("text-destructive");
    expect(buttonVariants({ variant: "destructive-outline" })).toContain("border-destructive/40");
    expect(buttonVariants({ variant: "destructive-ghost" })).toContain("hover:bg-destructive/10");
    expect(buttonVariants({ variant: "destructive-ghost" })).toContain("focus-visible:ring-destructive/30");
  });

  it.each([
    ["icon-xs", "h-6", "w-6", "rounded-[calc(var(--radius)-7px)]"],
    ["icon-sm", "h-7", "w-7", "rounded-[calc(var(--radius)-6px)]"],
    ["icon-md", "h-8", "w-8", "rounded-sm"],
    ["icon", "h-9", "w-9", "rounded-md"],
    ["icon-lg", "h-12", "w-12", "rounded-md"],
  ] as const)("provides the %s icon size with proportional corner radius", (size, heightClass, widthClass, radiusClass) => {
    const classes = buttonVariants({ size });
    expect(classes).toContain(heightClass);
    expect(classes).toContain(widthClass);
    expect(classes).toContain(radiusClass);
  });

  it("scales border radius proportionally for compact button sizes", async () => {
    await act(async () => {
      root.render(
        <>
          <Button size="default" data-test-size="default">Default</Button>
          <Button size="sm" data-test-size="sm">Small</Button>
          <Button size="xs" data-test-size="xs">XS</Button>
        </>,
      );
    });

    expect(container.querySelector('[data-test-size="default"]')?.className).toContain("rounded-md");
    const smClass = container.querySelector('[data-test-size="sm"]')?.className ?? "";
    expect(smClass).toContain("rounded-sm");
    expect(smClass).not.toContain("rounded-md");
    const xsClass = container.querySelector('[data-test-size="xs"]')?.className ?? "";
    expect(xsClass).toContain("rounded-[calc(var(--radius)-7px)]");
    expect(xsClass).not.toContain("rounded-md");
  });

  it("supports compact inline actions without losing shared interaction states", () => {
    const classes = buttonVariants({ variant: "link", size: "inline" });
    expect(classes).toContain("h-auto");
    expect(classes).toContain("focus-visible:ring-1");
    expect(classes).toContain("disabled:pointer-events-none");
  });

  it("renders every semantic variant and standard size through one state matrix", async () => {
    const variants = [
      "default",
      "destructive",
      "destructive-secondary",
      "destructive-ghost",
      "destructive-outline",
      "outline",
      "secondary",
      "ghost",
      "sidebar",
      "rail",
      "link",
    ] as const;
    const sizes = [
      "default",
      "sm",
      "lg",
      "inline",
      "icon-xs",
      "icon-sm",
      "icon-md",
      "icon",
      "icon-lg",
    ] as const;

    await act(async () => {
      root.render(
        <>
          {variants.map((variant) => (
            <Button key={variant} variant={variant} data-variant={variant}>
              {variant}
            </Button>
          ))}
          {sizes.map((size) => (
            <Button key={size} size={size} data-size={size} aria-label={size} />
          ))}
          <Button disabled data-state="disabled">Disabled</Button>
        </>,
      );
    });

    expect(container.querySelectorAll("[data-variant]")).toHaveLength(variants.length);
    expect(container.querySelectorAll("[data-size]")).toHaveLength(sizes.length);
    expect(container.querySelector<HTMLButtonElement>("[data-state='disabled']")?.disabled).toBe(true);
    for (const button of container.querySelectorAll("button")) {
      expect(button.className).toContain("focus-visible:ring-1");
      expect(button.className).toContain("disabled:opacity-50");
    }
  });

  it("forwards disabled behavior and refs to a native button", async () => {
    const onClick = vi.fn();
    const buttonRef = createRef<HTMLButtonElement>();

    await act(async () => {
      root.render(
        <Button disabled onClick={onClick} ref={buttonRef}>
          Save
        </Button>,
      );
    });

    expect(buttonRef.current).toBeInstanceOf(HTMLButtonElement);
    expect(buttonRef.current?.disabled).toBe(true);
    buttonRef.current?.click();
    expect(onClick).not.toHaveBeenCalled();
  });

  it("composes its behavior through asChild", async () => {
    await act(async () => {
      root.render(
        <Button asChild variant="outline">
          <a href="#details">Details</a>
        </Button>,
      );
    });

    const link = container.querySelector<HTMLAnchorElement>("a")!;
    expect(link.getAttribute("href")).toBe("#details");
    expect(link.className).toContain("border-border");
    expect(container.querySelector("button")).toBeNull();
  });
});
