// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVoiceStore } from "../state/voice-store";
import { PreJoinView } from "./voice-room-prejoin";

vi.mock("@/components/ui/avatar", () => ({
  Avatar: ({ alt, fallback }: { alt: string; fallback: string }) => (
    <span data-testid="avatar" aria-label={alt}>{fallback}</span>
  ),
}));

describe("PreJoinView", () => {
  let container: HTMLDivElement;
  let root: Root;
  const joinRoom = vi.fn(async () => undefined);
  const cancelJoin = vi.fn(async () => undefined);

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    joinRoom.mockClear();
    cancelJoin.mockClear();
    useVoiceStore.setState({ joinRoom, cancelJoin });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  async function renderView(props: Parameters<typeof PreJoinView>[0]) {
    await act(async () => {
      root.render(createElement(PreJoinView, props));
    });
  }

  it("shows empty copy when no one is in voice", async () => {
    await renderView({
      roomName: "De Stinkhoek",
      clientId: "bimmy@matrix.tungstn.io",
      roomId: "!stinkhoek:matrix.tungstn.io",
      isLoading: false,
      participants: [],
    });

    expect(container.textContent).toContain("De Stinkhoek");
    expect(container.textContent).toContain("No one is in voice");
    expect(container.querySelector('[data-testid="prejoin-participants"]')).toBeNull();
    expect(container.querySelectorAll("svg")).toHaveLength(0);

    const backdrop = container.querySelector<HTMLElement>('[data-slot="prejoin-backdrop"]');
    expect(backdrop).not.toBeNull();
    expect(backdrop?.classList.contains("voice-prejoin-backdrop")).toBe(true);
  });

  it("renders without icons in loading and error states", async () => {
    await renderView({
      roomName: "De Stinkhoek",
      clientId: "bimmy@matrix.tungstn.io",
      roomId: "!stinkhoek:matrix.tungstn.io",
      isLoading: true,
      participants: [],
    });

    expect(container.textContent).toContain("Voice connecting");
    expect(container.textContent).toContain("Cancel");
    expect(container.querySelectorAll("svg")).toHaveLength(0);

    await renderView({
      roomName: "De Stinkhoek",
      clientId: "bimmy@matrix.tungstn.io",
      roomId: "!stinkhoek:matrix.tungstn.io",
      isLoading: false,
      error: "LiveKit unreachable",
      participants: [],
    });

    expect(container.textContent).toContain("Voice connection failed");
    expect(container.textContent).toContain("LiveKit unreachable");
    expect(container.textContent).toContain("Retry");
    expect(container.querySelectorAll("svg")).toHaveLength(0);
  });

  it("shows a single existing participant in voice instead of the empty message", async () => {
    await renderView({
      roomName: "De Stinkhoek",
      clientId: "bimmy@matrix.tungstn.io",
      roomId: "!stinkhoek:matrix.tungstn.io",
      isLoading: false,
      participants: [
        {
          userId: "@garboetlr:matrix.org",
          displayName: "Henk",
          avatarUrl: "mxc://matrix.org/avatar",
        },
      ],
    });

    expect(container.textContent).toContain("Henk is in voice");
    expect(container.textContent).not.toContain("No one is in voice");
    expect(container.querySelector('[data-testid="prejoin-participants"]')).not.toBeNull();
  });

  it("formats two and many participants with overflow count", async () => {
    await renderView({
      roomName: "De Stinkhoek",
      clientId: "bimmy@matrix.tungstn.io",
      roomId: "!stinkhoek:matrix.tungstn.io",
      isLoading: false,
      participants: [
        { userId: "@a:example.org", displayName: "Henk", avatarUrl: null },
        { userId: "@b:example.org", displayName: "Alice", avatarUrl: null },
      ],
    });
    expect(container.textContent).toContain("Henk and Alice are in voice");

    await renderView({
      roomName: "De Stinkhoek",
      clientId: "bimmy@matrix.tungstn.io",
      roomId: "!stinkhoek:matrix.tungstn.io",
      isLoading: false,
      participants: Array.from({ length: 8 }, (_, index) => ({
        userId: `@user${index}:example.org`,
        displayName: `User ${index + 1}`,
        avatarUrl: null,
      })),
    });
    expect(container.textContent).toContain("8 people in voice");
    expect(container.textContent).toContain("+2");
    expect(container.querySelectorAll('[data-testid="avatar"]')).toHaveLength(6);
  });

  it("invokes joinRoom on Join Voice click", async () => {
    await renderView({
      roomName: "De Stinkhoek",
      clientId: "bimmy@matrix.tungstn.io",
      roomId: "!stinkhoek:matrix.tungstn.io",
      isLoading: false,
      participants: [{ userId: "@garboetlr:matrix.org", displayName: "Henk", avatarUrl: null }],
    });

    const joinButton = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Join Voice"),
    );
    expect(joinButton).toBeDefined();

    await act(async () => {
      joinButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(joinRoom).toHaveBeenCalledWith(
      "bimmy@matrix.tungstn.io",
      "!stinkhoek:matrix.tungstn.io",
    );
  });

  it("disables Join Voice and explains why when canJoinVoice is false", async () => {
    await renderView({
      roomName: "De Stinkhoek",
      clientId: "bimmy@matrix.tungstn.io",
      roomId: "!stinkhoek:matrix.tungstn.io",
      isLoading: false,
      error: "Stale error should not turn Join into Retry",
      canJoinVoice: false,
      participants: [],
    });

    expect(container.textContent).toContain(
      "Your role does not have permission to join voice in this room.",
    );
    expect(container.textContent).not.toContain("Voice connection failed");
    expect(container.querySelectorAll("svg")).toHaveLength(0);

    const joinButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent?.includes("Join Voice"),
    );
    expect(joinButton).toBeDefined();
    expect(joinButton?.disabled).toBe(true);

    await act(async () => {
      joinButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(joinRoom).not.toHaveBeenCalled();
  });
});
