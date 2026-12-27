// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerAccessNotice } from "./composer-access";

describe("ComposerAccessNotice", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("renders upgraded copy alongside the shared replacement action control", async () => {
    const onJoin = vi.fn();
    await act(async () =>
      root.render(
        <ComposerAccessNotice
          access="upgraded"
          clientId="alice@example.org"
          roomId="!old:example.org"
          replacementAction={{ kind: "join", onAction: onJoin }}
        />,
      ),
    );

    expect(container.textContent).toContain("This conversation continues in the replacement room.");
    const button = container.querySelector("button")!;
    expect(button.textContent).toBe("Join replacement");
    await act(async () => button.click());
    expect(onJoin).toHaveBeenCalledOnce();
  });

  it("omits the action button on upgraded notice when no replacement action is available", async () => {
    await act(async () =>
      root.render(
        <ComposerAccessNotice
          access="upgraded"
          clientId="alice@example.org"
          roomId="!old:example.org"
        />,
      ),
    );

    expect(container.textContent).toContain("This conversation continues in the replacement room.");
    expect(container.querySelector("button")).toBeNull();
  });
});
