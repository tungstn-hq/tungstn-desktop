// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SpacePageActions } from "./space-page-actions";

describe("SpacePageActions", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders ordered icon buttons with sentence-case labels and invokes callbacks without click events", async () => {
    const onInviteClick = vi.fn();
    const onOpenSettings = vi.fn();
    const onAddToSpaceClick = vi.fn();

    await act(async () => {
      root.render(createElement(
        TooltipProvider,
        null,
        createElement(SpacePageActions, {
          mode: "hero",
          canInvite: true,
          onInviteClick,
          onOpenSettings,
          onAddToSpaceClick,
        }),
      ));
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Invite people",
      "Add to space",
      "Space settings",
    ]);

    for (const button of buttons) {
      expect(button.textContent).toBe("");
      expect(button.className).toContain("h-8");
      expect(button.className).toContain("w-8");
    }

    // Invite and Settings are secondary outlines; Add to space is the single primary CTA.
    expect(buttons[0]!.className).toContain("border-border");
    expect(buttons[1]!.className).toContain("text-primary-foreground");
    expect(buttons[2]!.className).toContain("border-border");

    await clickButton("Invite people");
    expect(onInviteClick).toHaveBeenCalledWith();

    await clickButton("Add to space");
    expect(onAddToSpaceClick).toHaveBeenCalledWith();

    await clickButton("Space settings");
    expect(onOpenSettings).toHaveBeenCalledWith();
  });

  it("renders nothing when no actions are available", async () => {
    await act(async () => {
      root.render(createElement(
        TooltipProvider,
        null,
        createElement(SpacePageActions, {
          mode: "sticky",
          canInvite: false,
          onInviteClick: vi.fn(),
          onOpenSettings: undefined,
          onAddToSpaceClick: null,
        }),
      ));
    });

    expect(container.innerHTML).toBe("");
  });
});

async function clickButton(label: string): Promise<void> {
  const button = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button"))
    .find((entry) => entry.getAttribute("aria-label") === label || entry.textContent === label);
  expect(button).not.toBeUndefined();

  await act(async () => {
    button!.click();
  });
}
