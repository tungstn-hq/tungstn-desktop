// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AvatarUploadTrigger } from "./avatar-upload-trigger";

describe("AvatarUploadTrigger", () => {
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

  it("shares focus behavior and reveals its overlay to keyboard users", async () => {
    await act(async () => {
      root.render(
        <AvatarUploadTrigger
          aria-label="Change avatar"
          overlay="Change"
          shapeClassName="rounded-xl"
        >
          <span>Avatar</span>
        </AvatarUploadTrigger>,
      );
    });

    const button = container.querySelector("button")!;
    expect(button.getAttribute("aria-label")).toBe("Change avatar");
    expect(button.className).toContain("focus-visible:ring-1");
    const overlayContent = container.querySelector("[aria-hidden=true] span");
    expect(overlayContent?.className).toContain("group-focus-visible:opacity-100");
    expect(overlayContent?.className).toContain("items-center");
    expect(overlayContent?.className).toContain("justify-center");
  });
});
