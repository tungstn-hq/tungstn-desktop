// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NavigationHistoryControls } from "./navigation-history-controls";
import { useNavigationStore } from "./navigation-store";

vi.mock("./event-navigation", () => ({
  traverseHistory: vi.fn(),
  useEventNavigation: () => undefined,
}));

describe("NavigationHistoryControls", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useNavigationStore.setState({
      entries: [
        { clientId: "c1", destination: { kind: "inbox" } },
        { clientId: "c1", destination: { kind: "room", roomId: "!a:example.com", context: { spaceId: null, otherRooms: false } } },
      ],
      cursor: 1,
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders back and forward buttons inside a single split pill", async () => {
    await act(async () => {
      root.render(<NavigationHistoryControls />);
    });

    const backButton = container.querySelector<HTMLButtonElement>('button[aria-label="Back"]');
    const forwardButton = container.querySelector<HTMLButtonElement>('button[aria-label="Forward"]');
    expect(backButton).not.toBeNull();
    expect(forwardButton).not.toBeNull();
    expect(backButton?.parentElement).toBe(forwardButton?.parentElement);

    const pill = backButton?.parentElement;
    expect(pill?.className).toContain("overflow-hidden");
    expect(pill?.className).toContain("rounded-full");
    expect(pill?.className).toContain("gap-px");
    expect(backButton?.className).toContain("rounded-r-none");
    expect(backButton?.className).toContain("focus-visible:ring-inset");
    expect(forwardButton?.className).toContain("rounded-l-none");
    expect(forwardButton?.className).toContain("focus-visible:ring-inset");
    expect(backButton?.type).toBe("button");
    expect(forwardButton?.type).toBe("button");
    expect(backButton?.disabled).toBe(false);
    expect(forwardButton?.disabled).toBe(true);
  });
});
