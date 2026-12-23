// @vitest-environment happy-dom

import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MediaActionButton } from "./media-action-button";

describe("MediaActionButton", () => {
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

  it("combines shared button behavior with the media surface policy", async () => {
    const ref = createRef<HTMLButtonElement>();
    await act(async () => {
      root.render(
        <MediaActionButton ref={ref} aria-label="Download" disabled />,
      );
    });

    expect(ref.current?.type).toBe("button");
    expect(ref.current?.disabled).toBe(true);
    expect(ref.current?.className).toContain("h-8");
    expect(ref.current?.className).toContain("focus-visible:ring-1");
    expect(ref.current?.className).toContain("hover:bg-accent");
  });
});
