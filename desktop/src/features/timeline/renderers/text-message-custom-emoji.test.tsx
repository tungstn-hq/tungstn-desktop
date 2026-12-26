// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LARGE_EMOJI_MAX_COUNT,
  NATIVE_LARGE_EMOJI_INNER_CLASSNAMES,
} from "../rich-text/emoji";
import {
  cleanupTextMessageElectronApi,
  cleanupTextMessageTestRoot,
  createTextMessageTestRoot,
  installResizeObserverMock,
  installTextMessageElectronApi,
  resetTextMessageRendererMocks,
  restoreResizeObserverMock,
  type ResizeObserverMockState,
  type TextMessageTestRoot,
} from "./text-message-test-harness";
import { EmoteMessage, NoticeMessage, TextMessage } from "./text-message";
import { RichTextContent } from "./text/rich-text-content";

describe("TextMessage custom emoji rendering", () => {
  let testRoot: TextMessageTestRoot;
  let resizeObserverMock: ResizeObserverMockState;

  beforeEach(() => {
    testRoot = createTextMessageTestRoot();
    resetTextMessageRendererMocks();
    installTextMessageElectronApi();
    resizeObserverMock = installResizeObserverMock();
  });

  afterEach(async () => {
    await cleanupTextMessageTestRoot(testRoot);
    restoreResizeObserverMock(resizeObserverMock);
    cleanupTextMessageElectronApi();
  });

  it("resolves formatted custom emoji mxc URLs through the original media cache", async () => {
    await act(async () => {
      testRoot.root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$emoji",
          body: "hello :tungstn:",
          formattedBody: "hello <img data-mx-emoticon=\"true\" src=\"mxc://matrix.example.org/tungstn\" alt=\":tungstn:\" title=\":tungstn:\">",
          format: "org.matrix.custom.html",
          autoplayGifs: true,
          collapseImagesByDefault: false,
          previewMedia: true,
          previewUrls: false,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    const image = testRoot.container.querySelector<HTMLImageElement>("img[data-mx-emoticon]");
    expect(image).not.toBeNull();
    expect(image?.getAttribute("data-original-src")).toBe("mxc://matrix.example.org/tungstn");
    const wrapper = image?.parentElement;
    expect(wrapper?.classList.contains("custom-emoji")).toBe(true);
    expect(wrapper?.classList.contains("size-6")).toBe(true);
    expect(wrapper?.classList.contains("align-[calc(0.5cap-0.75rem)]")).toBe(true);
    expect(wrapper?.className).not.toContain("rounded");
    expect(image?.classList.contains("size-full")).toBe(true);
    expect(image?.className).not.toContain("rounded");
    const richText = testRoot.container.querySelector<HTMLDivElement>(".rich-text");
    expect(richText?.classList.contains("leading-6")).toBe(true);
    expect(richText?.classList.contains("leading-relaxed")).toBe(false);

    const src = image?.getAttribute("src") ?? "";
    const parsed = new URL(src);
    expect(parsed.protocol).toBe("tungstn-media-playback:");
    expect(parsed.hostname).toBe("media");
    expect(parsed.searchParams.get("clientId")).toBe("client-1");
    expect(parsed.searchParams.get("source")).toBe("mxc://matrix.example.org/tungstn");
    expect(parsed.searchParams.has("width")).toBe(false);
    expect(parsed.searchParams.has("height")).toBe(false);
  });

  it("recovers legacy shortcode-shaped mxc emoji images without data-mx-emoticon", async () => {
    await act(async () => {
      testRoot.root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$legacy-emoji",
          body: ":tungstn:",
          formattedBody: "<img alt=\":tungstn:\" src=\"mxc://matrix.example.org/tungstn\" title=\":tungstn:\">",
          format: "org.matrix.custom.html",
          autoplayGifs: true,
          collapseImagesByDefault: false,
          previewMedia: true,
          previewUrls: false,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    const image = testRoot.container.querySelector<HTMLImageElement>("img[data-mx-emoticon]");
    expect(image).not.toBeNull();
    expect(image?.getAttribute("data-mx-emoticon")).toBe("true");
    expect(image?.getAttribute("data-original-src")).toBe("mxc://matrix.example.org/tungstn");
    expect(image?.getAttribute("src")).toContain("tungstn-media-playback://media");
    const wrapper = image?.parentElement;
    expect(wrapper?.classList.contains("custom-emoji")).toBe(true);
    expect(wrapper?.classList.contains("size-12")).toBe(true);
    expect(wrapper?.classList.contains("align-middle")).toBe(true);
    expect(wrapper?.className).not.toContain("rounded");
    expect(image?.classList.contains("size-full")).toBe(true);
    expect(image?.className).not.toContain("rounded");
    expect(testRoot.container.querySelector(".emoji-only-message img[data-mx-emoticon]")).toBe(image);
  });

  it("centers native and custom emoji in mixed large emoji formatted messages", async () => {
    await act(async () => {
      testRoot.root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$mixed-large-emoji",
          body: "💯 :glizzy_l:",
          formattedBody: "💯 <img data-mx-emoticon=\"true\" src=\"mxc://matrix.example.org/glizzy-l\" alt=\":glizzy_l:\" title=\":glizzy_l:\">",
          format: "org.matrix.custom.html",
          autoplayGifs: true,
          collapseImagesByDefault: false,
          previewMedia: true,
          previewUrls: false,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    const nativeEmoji = testRoot.container.querySelector<HTMLElement>(".emoji-only-message .native-large-emoji");
    const nativeInner = nativeEmoji?.firstElementChild;
    const customEmoji = testRoot.container.querySelector<HTMLImageElement>(".emoji-only-message img[data-mx-emoticon]");
    const customWrapper = customEmoji?.parentElement;
    expect(nativeEmoji?.classList.contains("size-12")).toBe(true);
    expect(nativeEmoji?.classList.contains("align-middle")).toBe(true);
    expect(nativeInner?.className).toBe(NATIVE_LARGE_EMOJI_INNER_CLASSNAMES);
    expect(customWrapper?.classList.contains("custom-emoji")).toBe(true);
    expect(customWrapper?.classList.contains("size-12")).toBe(true);
    expect(customWrapper?.classList.contains("align-middle")).toBe(true);
    expect(customWrapper?.className).not.toContain("rounded");
    expect(customEmoji?.classList.contains("size-full")).toBe(true);
    expect(customEmoji?.className).not.toContain("[");
    expect(customEmoji?.className).not.toContain("rounded");
  });

  it("keeps custom emoji-only formatted messages over the large limit at regular inline size", async () => {
    const formattedBody = Array.from({ length: LARGE_EMOJI_MAX_COUNT + 1 }, (_, index) =>
      `<img data-mx-emoticon="true" src="mxc://matrix.example.org/tungstn-${index}" alt=":tungstn:" title=":tungstn:">`,
    ).join(" ");

    await act(async () => {
      testRoot.root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$custom-emoji-only-over-limit",
          body: ":tungstn:".repeat(LARGE_EMOJI_MAX_COUNT + 1),
          formattedBody,
          format: "org.matrix.custom.html",
          autoplayGifs: true,
          collapseImagesByDefault: false,
          previewMedia: true,
          previewUrls: false,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    expect(testRoot.container.querySelector(".emoji-only-message")).toBeNull();
    const images = Array.from(testRoot.container.querySelectorAll<HTMLImageElement>("img[data-mx-emoticon]"));
    expect(images).toHaveLength(LARGE_EMOJI_MAX_COUNT + 1);
    expect(images.every((image) => image.classList.contains("size-full"))).toBe(true);
    expect(images.every((image) => image.parentElement?.classList.contains("size-6"))).toBe(true);
    expect(images.some((image) => image.classList.contains("size-12"))).toBe(false);
  });

  it("uses the room emoticon original source over repaired formatted image sources", async () => {
    await act(async () => {
      testRoot.root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$repaired-emoji",
          body: ":tungstn:",
          formattedBody: "<img data-mx-emoticon=\"true\" alt=\":tungstn:\" src=\"mxc://matrix.example.org/static-repair\" title=\":tungstn:\">",
          format: "org.matrix.custom.html",
          autoplayGifs: true,
          collapseImagesByDefault: false,
          previewMedia: true,
          previewUrls: false,
          roomEmoticonMap: new Map([[
            "tungstn",
            {
              shortcode: "tungstn",
              src: "mxc://matrix.example.org/animated-original",
              emojiId: null,
              sha256: null,
              hasLocalVerifiedCopy: false,
            },
          ]]),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    const image = testRoot.container.querySelector<HTMLImageElement>("img[data-mx-emoticon]");
    expect(image?.getAttribute("data-original-src")).toBe("mxc://matrix.example.org/animated-original");

    const parsed = new URL(image?.getAttribute("src") ?? "");
    expect(parsed.protocol).toBe("tungstn-media-playback:");
    expect(parsed.searchParams.get("source")).toBe("mxc://matrix.example.org/animated-original");
  });

  it("pauses potentially animated inline custom emoji when autoplayGifs is false while keeping static PNG emoji crisp", async () => {
    const roomEmoticonMap = new Map([
      ["party", {
        shortcode: "party",
        src: "mxc://matrix.example.org/party-gif",
        emojiId: "te_party",
        sha256: null,
        hasLocalVerifiedCopy: false,
        mime: "image/gif",
      }],
      ["staticpng", {
        shortcode: "staticpng",
        src: "mxc://matrix.example.org/static-png",
        emojiId: "te_static",
        sha256: null,
        hasLocalVerifiedCopy: false,
        mime: "image/png",
      }],
    ]);

    const renderText = (autoplayGifs: boolean) => act(async () => {
      testRoot.root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$autoplay-emoji",
          body: "hi :party: and :staticpng:",
          formattedBody: null,
          format: null,
          autoplayGifs,
          collapseImagesByDefault: false,
          previewMedia: true,
          previewUrls: false,
          roomEmoticonMap,
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    await renderText(false);

    const images = Array.from(testRoot.container.querySelectorAll<HTMLImageElement>("img[data-mx-emoticon]"));
    expect(images).toHaveLength(2);
    const partyImg = images.find((img) => img.getAttribute("data-original-src") === "mxc://matrix.example.org/party-gif");
    const staticImg = images.find((img) => img.getAttribute("data-original-src") === "mxc://matrix.example.org/static-png");

    expect(new URL(partyImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-cache:");
    expect(new URL(partyImg?.getAttribute("src") ?? "").searchParams.get("animated")).toBe("false");
    expect(new URL(staticImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-playback:");

    await act(async () => {
      partyImg?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(new URL(partyImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-playback:");

    await act(async () => {
      partyImg?.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
    expect(new URL(partyImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-cache:");

    await renderText(true);
    expect(new URL(partyImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-playback:");
  });

  it("threads autoplayGifs to custom emoji in NoticeMessage and EmoteMessage", async () => {
    const roomEmoticonMap = new Map([
      ["party", {
        shortcode: "party",
        src: "mxc://matrix.example.org/party-webp",
        emojiId: null,
        sha256: null,
        hasLocalVerifiedCopy: false,
        mime: "image/webp",
      }],
    ]);

    await act(async () => {
      testRoot.root.render(
        createElement(NoticeMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$notice-emoji",
          body: "notice :party:",
          formattedBody: null,
          autoplayGifs: false,
          roomEmoticonMap,
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });
    const noticeImg = testRoot.container.querySelector<HTMLImageElement>("img[data-mx-emoticon]");
    expect(new URL(noticeImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-cache:");

    await act(async () => {
      testRoot.root.render(
        createElement(EmoteMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$emote-emoji",
          senderName: "Alice",
          body: "dances :party:",
          formattedBody: null,
          autoplayGifs: false,
          roomEmoticonMap,
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });
    const emoteImg = testRoot.container.querySelector<HTMLImageElement>("img[data-mx-emoticon]");
    expect(new URL(emoteImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-cache:");

    await act(async () => {
      emoteImg?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(new URL(emoteImg?.getAttribute("src") ?? "").protocol).toBe("tungstn-media-playback:");
  });

  it("preserves every custom emoji when multiple images share a .custom-emoji parent", async () => {
    await act(async () => {
      testRoot.root.render(
        createElement(RichTextContent, {
          html: '<span class="custom-emoji"><img data-mx-emoticon src="mxc://matrix.example.org/a" alt=":a:"><img data-mx-emoticon src="mxc://matrix.example.org/b" alt=":b:"></span>',
          clientId: "client-1",
          roomId: "!room:example",
          className: "rich-text",
          roomEmoticonMap: new Map(),
          autoplayGifs: false,
        }),
      );
    });

    const images = Array.from(testRoot.container.querySelectorAll<HTMLImageElement>("img[data-mx-emoticon]"));
    expect(images).toHaveLength(2);
    expect(images.map((img) => img.getAttribute("data-original-src"))).toEqual([
      "mxc://matrix.example.org/a",
      "mxc://matrix.example.org/b",
    ]);
  });
});
