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

  it("does not pass click events to action callbacks", async () => {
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

    await clickButton("Open space settings");
    expect(onOpenSettings).toHaveBeenCalledWith();

    await clickButton("Invite people");
    expect(onInviteClick).toHaveBeenCalledWith();

    await clickButton("Add to Space");
    expect(onAddToSpaceClick).toHaveBeenCalledWith();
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
