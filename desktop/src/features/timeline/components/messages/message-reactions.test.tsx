// @vitest-environment happy-dom
import { createElement } from "react";
import type { ButtonHTMLAttributes } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactionGroup } from "@/core/types";
import type { RenderedEmoticon } from "../emoticons/emoticon-rendering";
import { ReactionPills } from "./message-reactions";

vi.mock("@/components/ui/button", () => ({
  Button: (props: ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement("button", props, props.children),
}));

describe("ReactionPills", () => {
  let container: HTMLDivElement;
  let root: Root;
  let roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>;
  const reactions: ReactionGroup[] = [{
    key: "😀",
    count: 1,
    senders: ["@alice:example.com"],
    includes_self: false,
  }];

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    roomEmoticonMap = new Map();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("opens the shared picker from the add reaction button", async () => {
    const onOpenPicker = vi.fn();

    await act(async () => {
      root.render(
        createElement(ReactionPills, {
          clientId: "client-1",
          roomId: "!room:example.com",
          eventId: "$event",
          reactions,
          onToggle: vi.fn(),
          onOpenPicker,
          roomEmoticonMap,
        }),
      );
    });

    const addReactionButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.getAttribute("aria-label") === "Add reaction");
    expect(addReactionButton).toBeTruthy();

    await act(async () => {
      addReactionButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(onOpenPicker).toHaveBeenCalledTimes(1);
    expect(onOpenPicker.mock.calls[0]?.[0]).toBe("$event");
  });

  it("toggles an own reaction using the message ID and key", async () => {
    const onToggle = vi.fn();
    await act(async () => {
      root.render(createElement(ReactionPills, {
        clientId: "client-1",
        roomId: "!room:example.com",
        eventId: "$message",
        reactions: [{ ...reactions[0]!, includes_self: true }],
        onToggle,
        roomEmoticonMap,
      }));
    });

    const button = container.querySelector("button");
    expect(button?.getAttribute("aria-pressed")).toBe("true");
    expect(button?.getAttribute("aria-label")).toBe("😀, 1 reaction");
    await act(async () => {
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onToggle).toHaveBeenCalledExactlyOnceWith("$message", "😀");
  });

  it("pauses animated custom emoji reactions when autoplayGifs is false and animates on hover, focus, or autoplay", async () => {
    const animatedMap: ReadonlyMap<string, RenderedEmoticon> = new Map([
      ["party", {
        shortcode: "party",
        src: "mxc://example.com/party",
        emojiId: "te_party",
        sha256: null,
        hasLocalVerifiedCopy: false,
        mime: "image/gif",
      }],
      ["staticpng", {
        shortcode: "staticpng",
        src: "mxc://example.com/staticpng",
        emojiId: "te_static",
        sha256: null,
        hasLocalVerifiedCopy: false,
        mime: "image/png",
      }],
    ]);
    const customReactions: ReactionGroup[] = [
      { key: ":party:", count: 2, senders: ["@alice:example.com", "@bob:example.com"], includes_self: false },
      { key: ":staticpng:", count: 1, senders: ["@alice:example.com"], includes_self: false },
    ];

    const renderPills = (autoplayGifs: boolean) => act(async () => {
      root.render(createElement(ReactionPills, {
        clientId: "client-1",
        roomId: "!room:example.com",
        eventId: "$custom-reactions",
        reactions: customReactions,
        onToggle: vi.fn(),
        roomEmoticonMap: animatedMap,
        autoplayGifs,
      }));
    });

    await renderPills(false);

    const partyButton = container.querySelector<HTMLButtonElement>('button[aria-label=":party:, 2 reactions"]');
    const partyImg = partyButton?.querySelector<HTMLImageElement>("img");
    const staticImg = container.querySelector<HTMLImageElement>('button[aria-label=":staticpng:, 1 reaction"] img');

    expect(new URL(partyImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-cache:");
    expect(new URL(partyImg?.getAttribute("src") ?? "").searchParams.get("animated")).toBe("false");
    expect(new URL(staticImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-playback:");

    await act(async () => {
      partyButton?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(new URL(partyImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-playback:");

    await act(async () => {
      partyButton?.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
    expect(new URL(partyImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-cache:");

    await act(async () => {
      partyButton?.focus();
    });
    expect(new URL(partyImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-playback:");

    await act(async () => {
      partyButton?.blur();
    });
    expect(new URL(partyImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-cache:");

    await renderPills(true);
    expect(new URL(partyImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-playback:");
  });
});
