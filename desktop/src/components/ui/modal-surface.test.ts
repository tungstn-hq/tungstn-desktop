import { describe, expect, it } from "vitest";
import { dialogFooterVariants } from "./dialog";
import { modalOverlayClassName, modalSurfaceClassName } from "./modal-surface";

describe("modal surface styles", () => {
  it("keeps modal adapters on the same overlay and surface foundation", () => {
    expect(modalOverlayClassName).toContain("bg-black/60");
    expect(modalOverlayClassName).toContain("backdrop-blur-sm");
    expect(modalOverlayClassName).toContain("duration-200");
    expect(modalSurfaceClassName).toContain("rounded-2xl");
    expect(modalSurfaceClassName).toContain("bg-card");
    expect(modalSurfaceClassName).toContain("shadow-2xl");
  });

  it("owns separated footer chrome as a typed presentation", () => {
    const classes = dialogFooterVariants({ variant: "separated" });
    expect(classes).toContain("border-t");
    expect(classes).toContain("border-border/70");
    expect(classes).toContain("px-6");
    expect(classes).toContain("pb-6");
    expect(classes).toContain("pt-4");
  });
});
