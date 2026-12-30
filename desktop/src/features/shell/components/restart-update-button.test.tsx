// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { DesktopUpdateStatus } from "../../../../electron/desktop-update-types";

type UpdateView = Omit<DesktopUpdateStatus, "mode">;
type MockVoiceJoinState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "success"; data: { isScreenSharing: boolean; isScreenSharingPending: boolean } };

const mocks = vi.hoisted(() => ({
  status: { phase: "idle" } as UpdateView,
  restartToUpdate: vi.fn(),
  joinState: { status: "idle" } as MockVoiceJoinState,
}));

vi.mock("@/core/platform/desktop-updates", () => ({
  useDesktopUpdateStatus: () => mocks.status,
  restartToUpdate: (...args: unknown[]) => mocks.restartToUpdate(...args),
}));

vi.mock("@/features/voice", () => ({
  useVoiceStore: {
    getState: () => ({ joinState: mocks.joinState }),
  },
}));

import { RestartUpdateButton } from "./restart-update-button";

describe("RestartUpdateButton", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.status = { phase: "idle" };
    mocks.joinState = { status: "idle" };
    mocks.restartToUpdate.mockReset();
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

  async function renderButton(props: { className?: string; fullLabel?: boolean } = {}) {
    await act(async () => {
      root.render(
        <TooltipProvider>
          <RestartUpdateButton {...props} />
        </TooltipProvider>,
      );
    });
    return container.querySelector("button");
  }

  it.each<UpdateView>([
    { phase: "idle" },
    { phase: "checking" },
    { phase: "downloading", version: "2026.12.2", percent: 50 },
    { phase: "current" },
    { phase: "unavailable", guidance: "development" },
    { phase: "error", problem: "download" },
  ])("renders nothing when phase is $phase", async (status) => {
    mocks.status = status;
    const button = await renderButton();
    expect(button).toBeNull();
  });

  it("renders a compact Tailwind-only Update pill in ready state and forwards voice/share state on click", async () => {
    mocks.status = { phase: "ready", version: "2026.12.2" };
    mocks.joinState = {
      status: "success",
      data: { isScreenSharing: false, isScreenSharingPending: true },
    };

    const button = await renderButton();
    expect(button).not.toBeNull();
    expect(button?.textContent).toBe("Update");
    expect(button?.getAttribute("aria-label")).toBe("Restart to update to 2026.12.2");
    expect(button?.getAttribute("style")).toBeNull();
    expect(button?.className).toContain("h-6");
    expect(button?.className).toContain("rounded-full");
    expect(button?.className).toContain("[-webkit-app-region:no-drag]");

    await act(async () => {
      button?.click();
    });
    expect(mocks.restartToUpdate).toHaveBeenCalledOnce();
    expect(mocks.restartToUpdate).toHaveBeenCalledWith({ call: true, share: true });
  });

  it("renders the full restart label when fullLabel is set and falls back cleanly without a version", async () => {
    mocks.status = { phase: "ready" };
    const button = await renderButton({ fullLabel: true, className: "fixed top-2 right-3" });
    expect(button).not.toBeNull();
    expect(button?.textContent).toBe("Restart to update");
    expect(button?.getAttribute("aria-label")).toBe("Restart to update");
    expect(button?.className).toContain("fixed");
  });

  it("shows an accessible busy Updating pill while installing and ignores clicks", async () => {
    mocks.status = { phase: "installing", version: "2026.12.2" };
    const button = await renderButton();
    expect(button).not.toBeNull();
    expect(button?.textContent).toBe("Updating…");
    expect(button?.getAttribute("aria-label")).toBe("Installing 2026.12.2…");
    expect(button?.getAttribute("aria-disabled")).toBe("true");
    expect(button?.getAttribute("aria-busy")).toBe("true");
    expect(button?.hasAttribute("disabled")).toBe(false);

    await act(async () => {
      button?.click();
    });
    expect(mocks.restartToUpdate).not.toHaveBeenCalled();
  });

  it("falls back to generic installing copy when version is absent", async () => {
    mocks.status = { phase: "installing" };
    const button = await renderButton();
    expect(button?.getAttribute("aria-label")).toBe("Installing update…");
  });
});
