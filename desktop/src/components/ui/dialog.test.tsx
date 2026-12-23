// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./dialog";

describe("Dialog", () => {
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

  it("applies viewport clamping, header close clearance, text wrapping, and wrapping footer defaults", async () => {
    await act(async () => {
      root.render(
        <Dialog open>
          <DialogContent>
            <DialogHeader data-testid="dialog-header">
              <DialogTitle>Dialog title</DialogTitle>
              <DialogDescription>Dialog description</DialogDescription>
            </DialogHeader>
            <DialogFooter data-testid="dialog-footer" variant="separated">
              <span>Footer</span>
            </DialogFooter>
          </DialogContent>
        </Dialog>,
      );
    });

    const dialog = document.body.querySelector<HTMLElement>("[role='dialog']");
    const header = document.body.querySelector<HTMLElement>("[data-testid='dialog-header']");
    const title = dialog?.querySelector<HTMLElement>("h2");
    const description = dialog?.querySelector<HTMLElement>("p");
    const footer = document.body.querySelector<HTMLElement>("[data-testid='dialog-footer']");
    const closeButton = dialog?.querySelector<HTMLButtonElement>("[data-slot='dialog-close']");

    expect(dialog?.className).toContain("w-[calc(100vw-2rem)]");
    expect(dialog?.className).toContain("max-h-[calc(100dvh-2rem)]");
    expect(dialog?.className).toContain("overflow-y-auto");
    expect(dialog?.className).toContain("wrap-anywhere");
    expect(dialog?.className).toContain("max-w-lg");

    expect(header?.className).toContain("min-w-0");
    expect(header?.className).toContain("pr-8");

    expect(title?.className).toContain("min-w-0");
    expect(title?.className).toContain("wrap-anywhere");

    expect(description?.className).toContain("min-w-0");
    expect(description?.className).toContain("wrap-anywhere");

    expect(footer?.className).toContain("sm:flex-wrap");
    expect(footer?.className).toContain("border-t");

    expect(closeButton?.className).toContain("h-7");
    expect(closeButton?.className).toContain("w-7");
  });

  it("allows callers to override height and overflow defaults cleanly", async () => {
    await act(async () => {
      root.render(
        <Dialog open>
          <DialogContent className="h-[96vh] max-h-[96vh] w-[96vw] max-w-[96vw] overflow-hidden">
            <DialogTitle className="sr-only">Preview</DialogTitle>
          </DialogContent>
        </Dialog>,
      );
    });

    const dialog = document.body.querySelector<HTMLElement>("[role='dialog']");
    expect(dialog?.className).toContain("max-h-[96vh]");
    expect(dialog?.className).toContain("w-[96vw]");
    expect(dialog?.className).toContain("overflow-hidden");
    expect(dialog?.className).not.toContain("max-h-[calc(100dvh-2rem)]");
    expect(dialog?.className).not.toContain("overflow-y-auto");
  });
});
