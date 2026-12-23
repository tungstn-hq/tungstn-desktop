// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImageCropDialog } from "./image-crop-dialog";

describe("ImageCropDialog layout", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:crop-test");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it("preserves viewport bounds, close-button header clearance, and wrapping footer controls", async () => {
    const file = new File([new Uint8Array([1, 2, 3])], "avatar.png", { type: "image/png" });

    await act(async () => {
      root.render(
        <ImageCropDialog
          file={file}
          title="Position avatar with a long title"
          description="Crop your avatar"
          onCancel={vi.fn()}
          onConfirm={vi.fn()}
        />,
      );
    });

    const dialog = document.body.querySelector<HTMLElement>("[role='dialog']");
    expect(dialog?.className).toContain("w-[calc(100vw-2rem)]");
    expect(dialog?.className).toContain("max-h-[calc(100dvh-2rem)]");
    expect(dialog?.className).toContain("overflow-y-auto");
    expect(dialog?.className).toContain("max-w-sm");

    const title = dialog?.querySelector<HTMLElement>("h2");
    const header = title?.parentElement;
    expect(header?.className).toContain("pl-6");
    expect(header?.className).toContain("pr-12");

    const resetBtn = Array.from(dialog?.querySelectorAll("button") ?? []).find((btn) =>
      btn.textContent?.includes("Reset"),
    );
    const footer = resetBtn?.parentElement;
    expect(footer?.className).toContain("sm:flex-wrap");
    expect(resetBtn?.className).toContain("sm:mr-auto");
    expect(resetBtn?.className).not.toMatch(/(?:^|\s)mr-auto(?:\s|$)/);
    expect(resetBtn?.className).toContain("whitespace-normal");

    const zoomLabel = Array.from(dialog?.querySelectorAll("span") ?? []).find((span) =>
      span.textContent?.trim() === "Zoom",
    );
    expect(zoomLabel?.className).toContain("shrink-0");
    expect(zoomLabel?.className).toContain("whitespace-nowrap");
    const zoomSlider = dialog?.querySelector<HTMLElement>('[data-slot="slider"]');
    expect(zoomSlider?.className).toContain("flex-1");
    expect(zoomSlider?.className).not.toContain("w-full");
  });
});
