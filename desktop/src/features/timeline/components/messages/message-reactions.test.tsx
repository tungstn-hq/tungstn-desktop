// @vitest-environment happy-dom
import { createElement } from "react";
import type { ButtonHTMLAttributes } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactionGroup } from "@/core/types";
import type { RenderedEmoticon } from "../emoticons/emoticon-rendering";
import { TrackedRoomEmoticonImage } from "../emoticons/tracked-room-emoticon-image";
import { ReactionDetailsDialog } from "./reaction-details-dialog";
import { ReactionPills } from "./message-reactions";
import { ReactionPreview } from "./reaction-preview";

const bridgeMocks = vi.hoisted(() => ({
  listMessageReactions: vi.fn().mockResolvedValue({ reactions: [], nextBatch: null }),
  recordRoomEmoticonFetchFailure: vi.fn().mockResolvedValue(undefined),
  recordRoomEmoticonValidated: vi.fn().mockResolvedValue(undefined),
  requestRoomEmoticonRepair: vi.fn().mockResolvedValue(undefined),
  runEmojiRepairWorker: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/core/bridge/emoji", () => ({
  recordRoomEmoticonFetchFailure: bridgeMocks.recordRoomEmoticonFetchFailure,
  recordRoomEmoticonValidated: bridgeMocks.recordRoomEmoticonValidated,
  runEmojiRepairWorker: bridgeMocks.runEmojiRepairWorker,
}));

vi.mock("@/core/bridge/preferences", () => ({
  getPreference: vi.fn().mockResolvedValue(false),
}));

vi.mock("@/core/bridge/rooms", () => ({
  listMessageReactions: bridgeMocks.listMessageReactions,
  requestRoomEmoticonRepair: bridgeMocks.requestRoomEmoticonRepair,
}));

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
    bridgeMocks.listMessageReactions.mockReset();
    bridgeMocks.listMessageReactions.mockResolvedValue({ reactions: [], nextBatch: null });
    bridgeMocks.recordRoomEmoticonFetchFailure.mockClear();
    bridgeMocks.recordRoomEmoticonValidated.mockClear();
    bridgeMocks.requestRoomEmoticonRepair.mockClear();
    bridgeMocks.runEmojiRepairWorker.mockClear();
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
    expect(new URL(partyImg?.getAttribute("src") ?? "").searchParams.get("purpose")).toBe("emoticon");
  });

  it("resolves known mxc:// reactions to room emoticons, preserves wire key on toggle, and falls back to :shortcode: on image error", async () => {
    const onToggle = vi.fn();
    const knownMap: ReadonlyMap<string, RenderedEmoticon> = new Map([
      ["blobcat", {
        shortcode: "blobcat",
        src: "mxc://example.com/blobcat-primary",
        portableMxcUrl: "mxc://example.com/blobcat-primary",
        mxcUrls: ["mxc://example.com/blobcat-primary", "mxc://example.com/blobcat-repair"],
        emojiId: "te_blobcat",
        sha256: null,
        hasLocalVerifiedCopy: false,
        mime: "image/png",
      }],
    ]);

    await act(async () => {
      root.render(createElement(ReactionPills, {
        clientId: "client-1",
        roomId: "!room:example.com",
        eventId: "$mxc-known",
        reactions: [
          { key: "mxc://example.com/blobcat-repair", count: 2, senders: ["@alice:example.com", "@bob:example.com"], includes_self: true },
          { key: "mxc://example.com/blobcat-primary", count: 0, senders: [], includes_self: false, failed: true },
        ],
        onToggle,
        roomEmoticonMap: knownMap,
        autoplayGifs: true,
      }));
    });

    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toContain("Could not send :blobcat:.");
    expect(status?.textContent).not.toContain("mxc://");

    const button = container.querySelector<HTMLButtonElement>('button[aria-label=":blobcat:, 2 reactions"]');
    expect(button).not.toBeNull();
    const img = button?.querySelector<HTMLImageElement>("img");
    expect(img).not.toBeNull();
    expect(img?.alt).toBe(":blobcat:");
    const imgUrl = new URL(img?.getAttribute("src") ?? "");
    expect(imgUrl.protocol).toBe("tungstn-media-playback:");
    expect(imgUrl.searchParams.get("purpose")).toBe("emoticon");
    expect(imgUrl.searchParams.get("source")).toBe("mxc://example.com/blobcat-primary");

    await act(async () => {
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onToggle).toHaveBeenCalledExactlyOnceWith("$mxc-known", "mxc://example.com/blobcat-repair");

    // Failing image degrades cleanly to :shortcode: fallback text.
    await act(async () => {
      img?.dispatchEvent(new Event("error"));
    });
    expect(button?.querySelector("img")).toBeNull();
    expect(button?.textContent).toContain(":blobcat:");
  });

  it("renders foreign mxc:// reactions through emoticon-scoped URLs, never leaks raw mxc:// labels, avoids room healing, and falls back to ImageOff", async () => {
    const onToggle = vi.fn();
    const foreignMxc = "mxc://remote.example/mystery_emoji";

    await act(async () => {
      root.render(createElement(ReactionPills, {
        clientId: "client-1",
        roomId: "!room:example.com",
        eventId: "$mxc-foreign",
        reactions: [
          { key: foreignMxc, count: 1, senders: ["@carol:remote.example"], includes_self: false },
          { key: foreignMxc, count: 0, senders: [], includes_self: false, failed: true },
        ],
        onToggle,
        roomEmoticonMap: new Map(),
        autoplayGifs: false,
      }));
    });

    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toContain("Could not send Custom emoji.");
    expect(status?.textContent).not.toContain("mxc://");

    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Custom emoji, 1 reaction"]');
    expect(button).not.toBeNull();
    const img = button?.querySelector<HTMLImageElement>("img");
    expect(img).not.toBeNull();
    expect(img?.alt).toBe("");
    const thumbUrl = new URL(img?.getAttribute("src") ?? "");
    expect(thumbUrl.protocol).toBe("tungstn-media-cache:");
    expect(thumbUrl.searchParams.get("purpose")).toBe("emoticon");
    expect(thumbUrl.searchParams.get("animated")).toBe("false");
    expect(thumbUrl.searchParams.get("source")).toBe(foreignMxc);

    // Clicking toggles with the exact wire mxc:// key.
    await act(async () => {
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onToggle).toHaveBeenCalledExactlyOnceWith("$mxc-foreign", foreignMxc);

    // When static thumbnail fails while paused, foreign MXC does NOT fall back to original poster fetch and renders ImageOff immediately.
    await act(async () => {
      img?.dispatchEvent(new Event("error"));
    });
    expect(button?.querySelector("img")).toBeNull();
    expect(button?.querySelector("svg.lucide-image-off")).not.toBeNull();
    expect(button?.textContent).not.toContain("mxc://");

    // Hovering tries the original emoticon URL; if that also errors, ImageOff is rendered without triggering room emoticon healing.
    await act(async () => {
      button?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    const hoveredImg = button?.querySelector<HTMLImageElement>("img");
    expect(hoveredImg).not.toBeNull();
    expect(new URL(hoveredImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-playback:");
    expect(new URL(hoveredImg?.getAttribute("src") ?? "").searchParams.get("purpose")).toBe("emoticon");

    await act(async () => {
      hoveredImg?.dispatchEvent(new Event("error"));
    });
    expect(button?.querySelector("img")).toBeNull();
    expect(button?.querySelector("svg.lucide-image-off")).not.toBeNull();
    expect(bridgeMocks.recordRoomEmoticonFetchFailure).not.toHaveBeenCalled();
    expect(bridgeMocks.requestRoomEmoticonRepair).not.toHaveBeenCalled();
  });

  it("propagates autoplayGifs and accessible labels in ReactionPreview and ReactionDetailsDialog", async () => {
    const knownMxc = "mxc://example.com/party";
    const foreignMxc = "mxc://other.example/alien";
    const animatedMap: ReadonlyMap<string, RenderedEmoticon> = new Map([
      ["party", {
        shortcode: "party",
        src: knownMxc,
        portableMxcUrl: knownMxc,
        mxcUrls: [knownMxc],
        emojiId: "te_party",
        sha256: null,
        hasLocalVerifiedCopy: false,
        mime: "image/gif",
      }],
    ]);

    await act(async () => {
      root.render(createElement(ReactionPreview, {
        clientId: "client-1",
        roomId: "!room:example.com",
        reaction: { key: foreignMxc, count: 1, senders: ["@alice:example.com"], includes_self: false },
        roomEmoticonMap: animatedMap,
        autoplayGifs: false,
        actionRef: { current: null },
        onOpen: vi.fn(),
      }));
    });
    const previewImg = container.querySelector<HTMLImageElement>("img");
    expect(new URL(previewImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-cache:");
    expect(new URL(previewImg?.getAttribute("src") ?? "").searchParams.get("purpose")).toBe("emoticon");
    expect(container.textContent).toContain("Custom emoji");
    expect(container.textContent).not.toContain("mxc://");

    await act(async () => {
      root.render(createElement(ReactionDetailsDialog, {
        clientId: "client-1",
        roomId: "!room:example.com",
        eventId: "$details",
        reactions: [
          { key: knownMxc, count: 1, senders: ["@alice:example.com"], includes_self: false },
          { key: foreignMxc, count: 1, senders: ["@bob:example.com"], includes_self: false },
        ],
        initialKey: knownMxc,
        roomEmoticonMap: animatedMap,
        autoplayGifs: false,
        onClose: vi.fn(),
        restoreFocus: vi.fn(),
      }));
    });

    const knownTab = document.body.querySelector<HTMLButtonElement>('button[role="tab"][aria-label=":party:, 1 reaction"]');
    const foreignTab = document.body.querySelector<HTMLButtonElement>('button[role="tab"][aria-label="Custom emoji, 1 reaction"]');
    expect(knownTab).not.toBeNull();
    expect(foreignTab).not.toBeNull();
    expect(document.body.querySelector('[role="list"]')?.getAttribute("aria-label")).toBe("People who reacted with :party:");

    // Unfocused foreign tab starts paused (thumbnail cache) and animates on hover/focus.
    const foreignTabImg = foreignTab?.querySelector<HTMLImageElement>("img");
    expect(new URL(foreignTabImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-cache:");
    expect(new URL(foreignTabImg?.getAttribute("src") ?? "").searchParams.get("purpose")).toBe("emoticon");

    await act(async () => {
      foreignTab?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(new URL(foreignTabImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-playback:");

    await act(async () => {
      foreignTab?.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
    expect(new URL(foreignTabImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-cache:");

    // Blurring the initially focused known tab pauses it, and hovering/focusing re-animates it.
    const knownTabImg = knownTab?.querySelector<HTMLImageElement>("img");
    await act(async () => {
      knownTab?.blur();
    });
    expect(new URL(knownTabImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-cache:");

    await act(async () => {
      knownTab?.focus();
    });
    expect(new URL(knownTabImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-playback:");
  });

  it("renders malformed mxc:// reaction keys as plain text with no <img> across pills, preview, and details dialog", async () => {
    const malformedKeys = ["mxc://../config", "mxc://bad host/id"];
    const malformedReactions: ReactionGroup[] = malformedKeys.map((key) => ({
      key,
      count: 1,
      senders: ["@alice:example.com"],
      includes_self: false,
    }));

    await act(async () => {
      root.render(createElement(ReactionPills, {
        clientId: "client-1",
        roomId: "!room:example.com",
        eventId: "$malformed-pills",
        reactions: malformedReactions,
        onToggle: vi.fn(),
        roomEmoticonMap: new Map(),
        autoplayGifs: true,
      }));
    });
    expect(container.querySelectorAll("img")).toHaveLength(0);
    for (const key of malformedKeys) {
      expect(container.textContent).toContain(key);
    }

    await act(async () => {
      root.render(createElement(ReactionPreview, {
        clientId: "client-1",
        roomId: "!room:example.com",
        reaction: malformedReactions[0]!,
        roomEmoticonMap: new Map(),
        autoplayGifs: true,
        actionRef: { current: null },
        onOpen: vi.fn(),
      }));
    });
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.textContent).toContain("mxc://../config");

    await act(async () => {
      root.render(createElement(ReactionDetailsDialog, {
        clientId: "client-1",
        roomId: "!room:example.com",
        eventId: "$malformed-details",
        reactions: malformedReactions,
        initialKey: malformedKeys[0]!,
        roomEmoticonMap: new Map(),
        autoplayGifs: true,
        onClose: vi.fn(),
        restoreFocus: vi.fn(),
      }));
    });
    const tabsList = document.body.querySelector('[role="tablist"]');
    expect(tabsList?.querySelectorAll("img")).toHaveLength(0);
    expect(document.body.querySelector('button[role="tab"][aria-label="mxc://../config, 1 reaction"]')).not.toBeNull();
    expect(document.body.querySelector('button[role="tab"][aria-label="mxc://bad host/id, 1 reaction"]')).not.toBeNull();
  });

  it("renders coexisting :shortcode: and mxc:// pills separately and toggles each with its verbatim wire key", async () => {
    const onToggle = vi.fn();
    const mxcKey = "mxc://example.com/blobcat";
    const map: ReadonlyMap<string, RenderedEmoticon> = new Map([
      ["blobcat", {
        shortcode: "blobcat",
        src: mxcKey,
        portableMxcUrl: mxcKey,
        mxcUrls: [mxcKey],
        emojiId: "te_blobcat",
        sha256: null,
        hasLocalVerifiedCopy: false,
        mime: "image/png",
      }],
    ]);

    await act(async () => {
      root.render(createElement(ReactionPills, {
        clientId: "client-1",
        roomId: "!room:example.com",
        eventId: "$coexist",
        reactions: [
          { key: ":blobcat:", count: 2, senders: ["@a:example.com", "@b:example.com"], includes_self: false },
          { key: mxcKey, count: 1, senders: ["@c:example.com"], includes_self: true },
        ],
        onToggle,
        roomEmoticonMap: map,
        autoplayGifs: true,
      }));
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
    expect(buttons).toHaveLength(2);
    expect(buttons[0]?.getAttribute("aria-label")).toBe(":blobcat:, 2 reactions");
    expect(buttons[1]?.getAttribute("aria-label")).toBe(":blobcat:, 1 reaction");

    await act(async () => {
      buttons[0]?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      buttons[1]?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onToggle).toHaveBeenNthCalledWith(1, "$coexist", ":blobcat:");
    expect(onToggle).toHaveBeenNthCalledWith(2, "$coexist", mxcKey);
  });

  it("renders TrackedRoomEmoticonImage fallback for unresolvable src or missing clientId, allows hovering paused fallback, and resets hover when switching preview reactions", async () => {
    await act(async () => {
      root.render(createElement(TrackedRoomEmoticonImage, {
        clientId: "client-1",
        roomId: "!room:example.com",
        emojiId: null,
        src: "https://untrusted.example/emoji.png",
        autoplayGifs: false,
        alt: ":legacy:",
        fallback: createElement("span", { "data-testid": "fallback-untrusted" }, ":legacy:"),
      }));
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('[data-testid="fallback-untrusted"]')?.textContent).toBe(":legacy:");

    await act(async () => {
      root.render(createElement(TrackedRoomEmoticonImage, {
        clientId: "",
        roomId: "!room:example.com",
        emojiId: null,
        src: "mxc://example.com/emoji",
        autoplayGifs: false,
        alt: "",
        fallback: createElement("span", { "data-testid": "fallback-no-client" }, "missing"),
      }));
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('[data-testid="fallback-no-client"]')?.textContent).toBe("missing");

    // Hovering a paused fallback (static thumbnail failed, original not failed yet) attempts the original URL,
    // and switching src after original failure does NOT carry stale hover to the next animated reaction.
    const failedMxc = "mxc://remote.example/broken";
    const animatedMxc = "mxc://example.com/party";
    const map: ReadonlyMap<string, RenderedEmoticon> = new Map([
      ["party", {
        shortcode: "party",
        src: animatedMxc,
        portableMxcUrl: animatedMxc,
        mxcUrls: [animatedMxc],
        emojiId: "te_party",
        sha256: null,
        hasLocalVerifiedCopy: false,
        mime: "image/gif",
      }],
    ]);

    await act(async () => {
      root.render(createElement(ReactionPreview, {
        clientId: "client-1",
        roomId: "!room:example.com",
        reaction: { key: failedMxc, count: 1, senders: ["@a:example.com"], includes_self: false },
        roomEmoticonMap: map,
        autoplayGifs: false,
        actionRef: { current: null },
        onOpen: vi.fn(),
      }));
    });
    const thumbImg = container.querySelector<HTMLImageElement>("img");
    expect(new URL(thumbImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-cache:");

    // Fail static thumbnail -> renders ImageOff inside hoverable fallback span.
    await act(async () => {
      thumbImg?.dispatchEvent(new Event("error"));
    });
    const fallbackIcon = container.querySelector("svg.lucide-image-off");
    expect(fallbackIcon).not.toBeNull();

    // Hovering the paused fallback retries the original URL.
    await act(async () => {
      fallbackIcon?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    const retriedImg = container.querySelector<HTMLImageElement>("img");
    expect(retriedImg).not.toBeNull();
    expect(new URL(retriedImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-playback:");

    // Original also fails -> renders ImageOff again without leaving hover stuck.
    await act(async () => {
      retriedImg?.dispatchEvent(new Event("error"));
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("svg.lucide-image-off")).not.toBeNull();

    // Re-render ReactionPreview with a different animated reaction (even without key remount!):
    // hover MUST NOT be stuck, so it starts paused on tungstn-media-cache:.
    await act(async () => {
      root.render(createElement(ReactionPreview, {
        clientId: "client-1",
        roomId: "!room:example.com",
        reaction: { key: animatedMxc, count: 1, senders: ["@a:example.com"], includes_self: false },
        roomEmoticonMap: map,
        autoplayGifs: false,
        actionRef: { current: null },
        onOpen: vi.fn(),
      }));
    });
    const nextPreviewImg = container.querySelector<HTMLImageElement>("img");
    expect(nextPreviewImg).not.toBeNull();
    expect(new URL(nextPreviewImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-cache:");
    expect(new URL(nextPreviewImg?.getAttribute("src") ?? "").searchParams.get("purpose")).toBe("emoticon");
  });

  it("uses sanitized MessageReaction.shortcode for foreign mxc:// reactions in ReactionDetailsDialog and falls back to Custom emoji when missing or invalid", async () => {
    const foreignWithValid = "mxc://remote.example/alien_wave";
    const foreignWithInvalid = "mxc://remote.example/alien_bad";
    bridgeMocks.listMessageReactions.mockResolvedValueOnce({
      reactions: [
        {
          sender: "@alice:remote.example",
          key: foreignWithValid,
          displayName: "Alice",
          avatarUrl: null,
          shortcode: "alien_wave",
        },
        {
          sender: "@bob:remote.example",
          key: foreignWithInvalid,
          displayName: "Bob",
          avatarUrl: null,
          shortcode: "mxc://remote.example/raw_leak",
        },
      ],
      nextBatch: null,
    });

    await act(async () => {
      root.render(createElement(ReactionDetailsDialog, {
        clientId: "client-1",
        roomId: "!room:example.com",
        eventId: "$foreign-shortcodes",
        reactions: [
          { key: foreignWithValid, count: 1, senders: ["@alice:remote.example"], includes_self: false },
          { key: foreignWithInvalid, count: 1, senders: ["@bob:remote.example"], includes_self: false },
        ],
        initialKey: foreignWithValid,
        roomEmoticonMap: new Map(),
        autoplayGifs: false,
        onClose: vi.fn(),
        restoreFocus: vi.fn(),
      }));
    });

    expect(
      document.body.querySelector('button[role="tab"][aria-label=":alien_wave:, 1 reaction"]'),
    ).not.toBeNull();
    expect(
      document.body.querySelector('[role="list"]')?.getAttribute("aria-label"),
    ).toBe("People who reacted with :alien_wave:");
    expect(
      document.body.querySelector('button[role="tab"][aria-label="Custom emoji, 1 reaction"]'),
    ).not.toBeNull();
    expect(document.body.textContent).not.toContain("mxc://");
  });
});
