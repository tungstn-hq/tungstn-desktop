// @vitest-environment happy-dom
import { act, memo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UserInfoPopoverProvider, useUserInfoPopover } from "./user-info-popover-context";

describe("UserInfoPopoverProvider", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("does not invalidate memoized consumers when only provider children change", async () => {
    let consumerRenderCount = 0;
    const Consumer = memo(function Consumer() {
      useUserInfoPopover();
      consumerRenderCount += 1;
      return <div>consumer</div>;
    });

    const render = async (version: number) => {
      await act(async () => {
        root.render(
          <UserInfoPopoverProvider>
            <Consumer />
            <span>{version}</span>
          </UserInfoPopoverProvider>,
        );
      });
    };

    await render(1);
    await render(2);

    expect(consumerRenderCount).toBe(1);
    expect(container.querySelector("span")?.textContent).toBe("2");
  });
});
