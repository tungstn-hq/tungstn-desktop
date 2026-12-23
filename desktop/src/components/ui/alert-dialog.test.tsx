// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from "./alert-dialog";

describe("AlertDialog", () => {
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

  it("constrains grid tracks, viewport bounds, wrapping text, and multi-line actions", async () => {
    await act(async () => {
      root.render(
        <AlertDialog open>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogMedia>
                <span aria-hidden="true">!</span>
              </AlertDialogMedia>
              <AlertDialogTitle>Delete very long item</AlertDialogTitle>
              <AlertDialogDescription>
                https://example.invalid/very-long-unbroken-token-that-must-wrap
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel action</AlertDialogCancel>
              <AlertDialogAction>Confirm long destructive action</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>,
      );
    });

    const content = document.body.querySelector<HTMLElement>("[data-slot='alert-dialog-content']");
    const header = document.body.querySelector<HTMLElement>("[data-slot='alert-dialog-header']");
    const media = document.body.querySelector<HTMLElement>("[data-slot='alert-dialog-media']");
    const title = document.body.querySelector<HTMLElement>("[data-slot='alert-dialog-title']");
    const description = document.body.querySelector<HTMLElement>(
      "[data-slot='alert-dialog-description']",
    );
    const footer = document.body.querySelector<HTMLElement>("[data-slot='alert-dialog-footer']");
    const cancel = document.body.querySelector<HTMLButtonElement>("[data-slot='alert-dialog-cancel']");
    const action = document.body.querySelector<HTMLButtonElement>("[data-slot='alert-dialog-action']");

    expect(content?.className).toContain("grid-cols-[minmax(0,1fr)]");
    expect(content?.className).toContain("w-[calc(100vw-2rem)]");
    expect(content?.className).toContain("max-h-[calc(100dvh-2rem)]");
    expect(content?.className).toContain("overflow-x-hidden");
    expect(content?.className).toContain("overflow-y-auto");
    expect(content?.className).toContain("wrap-anywhere");

    expect(header?.className).toContain("w-full");
    expect(header?.className).toContain("min-w-0");
    expect(header?.className).toContain("grid-cols-[minmax(0,1fr)]");
    expect(header?.className).toContain(
      "sm:group-data-[size=default]/alert-dialog-content:has-data-[slot=alert-dialog-media]:grid-cols-[auto_minmax(0,1fr)]",
    );
    expect(header?.className).not.toContain("place-items-center");
    expect(header?.className).not.toContain("place-items-start");

    expect(media?.className).toContain("justify-self-center");
    expect(media?.className).toContain(
      "sm:group-data-[size=default]/alert-dialog-content:justify-self-start",
    );

    expect(title?.className).toContain("min-w-0");
    expect(title?.className).toContain("max-w-full");
    expect(title?.className).toContain("wrap-anywhere");

    expect(description?.className).toContain("min-w-0");
    expect(description?.className).toContain("max-w-full");
    expect(description?.className).toContain("wrap-anywhere");

    expect(footer?.className).toContain("sm:flex-wrap");
    expect(footer?.className).not.toContain("grid-cols-2");

    for (const button of [cancel, action]) {
      expect(button?.className).toContain("h-auto");
      expect(button?.className).toContain("min-h-9");
      expect(button?.className).toContain("whitespace-normal");
      expect(button?.className).not.toContain("whitespace-nowrap");
    }
  });

  it("allows callers to override default wrapping classes on AlertDialogAction and AlertDialogCancel", async () => {
    await act(async () => {
      root.render(
        <AlertDialog open>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Confirm</AlertDialogTitle>
              <AlertDialogDescription>Proceed?</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel className="whitespace-nowrap">No</AlertDialogCancel>
              <AlertDialogAction className="whitespace-nowrap">Yes</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>,
      );
    });

    const cancel = document.body.querySelector<HTMLButtonElement>("[data-slot='alert-dialog-cancel']");
    const action = document.body.querySelector<HTMLButtonElement>("[data-slot='alert-dialog-action']");
    expect(cancel?.className).toContain("whitespace-nowrap");
    expect(cancel?.className).not.toContain("whitespace-normal");
    expect(action?.className).toContain("whitespace-nowrap");
    expect(action?.className).not.toContain("whitespace-normal");
  });
});
