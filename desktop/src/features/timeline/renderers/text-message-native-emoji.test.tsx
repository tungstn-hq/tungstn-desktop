// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LARGE_EMOJI_MAX_COUNT,
  NATIVE_INLINE_EMOJI_CLASSNAMES,
  NATIVE_INLINE_EMOJI_GLYPH_CLASSNAMES,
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

describe("TextMessage native emoji rendering", () => {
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

  it("wraps native emoji in mixed plain text messages", async () => {
    await act(async () => {
      testRoot.root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$mixed-native-emoji",
          body: "live love laugh 😀",
          formattedBody: null,
          format: null,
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

    const paragraph = testRoot.container.querySelector<HTMLParagraphElement>("p");
    expect(paragraph?.textContent).toBe("live love laugh 😀");
    const emoji = testRoot.container.querySelector<HTMLSpanElement>(".native-inline-emoji");
    const glyph = emoji?.firstElementChild as HTMLSpanElement | null;
    expect(emoji?.textContent).toBe("😀");
    expect(emoji?.className).toBe(NATIVE_INLINE_EMOJI_CLASSNAMES);
    expect(emoji?.classList.contains("size-6")).toBe(true);
    expect(emoji?.classList.contains("align-[calc(0.5cap-0.75rem)]")).toBe(true);
    expect(glyph?.tagName).toBe("SPAN");
    expect(glyph?.className).toBe(NATIVE_INLINE_EMOJI_GLYPH_CLASSNAMES);
    expect(glyph?.textContent).toBe("😀");
    expect(paragraph?.classList.contains("native-inline-emoji-line")).toBe(true);
    expect(paragraph?.classList.contains("leading-6")).toBe(true);
    expect(paragraph?.classList.contains("leading-relaxed")).toBe(false);
    expect(testRoot.container.querySelector(".emoji-only-message")).toBeNull();
  });

  it("preserves exact textContent for 2-span native inline emoji and resolves leading-6 over leading-relaxed across plain and rich TextMessage, NoticeMessage, and EmoteMessage", async () => {
    await act(async () => {
      testRoot.root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$plain-troep-emoji",
          body: "troep 😀",
          formattedBody: null,
          format: null,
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

    const plainTextParagraph = testRoot.container.querySelector<HTMLParagraphElement>("p");
    expect(plainTextParagraph?.textContent).toBe("troep 😀");
    expect(plainTextParagraph?.classList.contains("leading-6")).toBe(true);
    expect(plainTextParagraph?.classList.contains("leading-relaxed")).toBe(false);

    await act(async () => {
      testRoot.root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$plain-no-emoji",
          body: "troep plain",
          formattedBody: null,
          format: null,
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

    const plainNoEmojiParagraph = testRoot.container.querySelector<HTMLParagraphElement>("p");
    expect(plainNoEmojiParagraph?.classList.contains("leading-relaxed")).toBe(true);
    expect(plainNoEmojiParagraph?.classList.contains("leading-6")).toBe(false);

    await act(async () => {
      testRoot.root.render(
        createElement(NoticeMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$notice-inline-emoji",
          body: "troep 😀",
          formattedBody: null,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    const noticeParagraph = testRoot.container.querySelector<HTMLParagraphElement>("p");
    expect(noticeParagraph?.textContent).toBe("troep 😀");
    expect(noticeParagraph?.classList.contains("native-inline-emoji-line")).toBe(true);
    expect(noticeParagraph?.classList.contains("leading-6")).toBe(true);
    expect(noticeParagraph?.classList.contains("leading-relaxed")).toBe(false);

    await act(async () => {
      testRoot.root.render(
        createElement(EmoteMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$emote-inline-emoji",
          senderName: "Alice",
          body: "troep 😀",
          formattedBody: null,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    const emoteParagraph = testRoot.container.querySelector<HTMLParagraphElement>("p");
    expect(emoteParagraph?.textContent).toBe("Alice troep 😀");
    expect(emoteParagraph?.classList.contains("native-inline-emoji-line")).toBe(true);
    expect(emoteParagraph?.classList.contains("leading-6")).toBe(true);
    expect(emoteParagraph?.classList.contains("leading-relaxed")).toBe(false);

    await act(async () => {
      testRoot.root.render(
        createElement(EmoteMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$emote-rich-inline-emoji",
          senderName: "Alice",
          body: "troep 😀",
          formattedBody: "<p><strong>troep</strong> 😀</p>",
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    const emoteRichOuter = testRoot.container.querySelector<HTMLDivElement>(".rich-text");
    expect(emoteRichOuter?.textContent).toBe("Alice troep 😀");
    expect(emoteRichOuter?.classList.contains("leading-6")).toBe(true);
    expect(emoteRichOuter?.classList.contains("leading-relaxed")).toBe(false);
  });

  it("keeps native emoji-only plain text messages on the large emoji path", async () => {
    const emojiBody = "😆".repeat(LARGE_EMOJI_MAX_COUNT);

    await act(async () => {
      testRoot.root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$native-emoji-only",
          body: emojiBody,
          formattedBody: null,
          format: null,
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

    const emojiOnlyMessage = testRoot.container.querySelector(".emoji-only-message");
    expect(emojiOnlyMessage?.textContent).toBe(emojiBody);
    expect(emojiOnlyMessage?.classList.contains("text-sm")).toBe(false);
    expect(emojiOnlyMessage?.classList.contains("leading-relaxed")).toBe(false);
    expect(testRoot.container.querySelector(".native-inline-emoji")).toBeNull();

    const largeEmoji = Array.from(testRoot.container.querySelectorAll<HTMLElement>(".native-large-emoji"));
    expect(largeEmoji).toHaveLength(LARGE_EMOJI_MAX_COUNT);
    expect(largeEmoji.every((emoji) => emoji.classList.contains("size-12"))).toBe(true);
    expect(largeEmoji.every((emoji) => emoji.classList.contains("align-middle"))).toBe(true);
    const innerEmoji = largeEmoji[0]?.firstElementChild;
    expect(innerEmoji?.className).toBe(NATIVE_LARGE_EMOJI_INNER_CLASSNAMES);
  });

  it("keeps emoji-only plain text messages over the large limit at regular inline size", async () => {
    const emojiBody = "😆".repeat(LARGE_EMOJI_MAX_COUNT + 1);

    await act(async () => {
      testRoot.root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$native-emoji-only-over-limit",
          body: emojiBody,
          formattedBody: null,
          format: null,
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
    const emoji = testRoot.container.querySelector<HTMLSpanElement>(".native-inline-emoji");
    const glyph = emoji?.firstElementChild as HTMLSpanElement | null;
    expect(testRoot.container.querySelectorAll(".native-inline-emoji")).toHaveLength(LARGE_EMOJI_MAX_COUNT + 1);
    expect(emoji?.textContent).toBe("😆");
    expect(glyph?.className).toBe(NATIVE_INLINE_EMOJI_GLYPH_CLASSNAMES);
  });

  it("wraps native emoji in mixed formatted messages", async () => {
    await act(async () => {
      testRoot.root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$formatted-native-emoji",
          body: "live love laugh 😀",
          formattedBody: "<p>live love laugh 😀</p>",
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

    const richText = testRoot.container.querySelector<HTMLDivElement>(".rich-text");
    expect(richText?.textContent).toBe("live love laugh 😀");
    const emoji = testRoot.container.querySelector<HTMLSpanElement>(".native-inline-emoji");
    const glyph = emoji?.firstElementChild as HTMLSpanElement | null;
    expect(emoji?.textContent).toBe("😀");
    expect(emoji?.className).toBe(NATIVE_INLINE_EMOJI_CLASSNAMES);
    expect(emoji?.classList.contains("size-6")).toBe(true);
    expect(emoji?.classList.contains("align-[calc(0.5cap-0.75rem)]")).toBe(true);
    expect(glyph?.tagName).toBe("SPAN");
    expect(glyph?.className).toBe(NATIVE_INLINE_EMOJI_GLYPH_CLASSNAMES);
    expect(glyph?.textContent).toBe("😀");
    expect(richText?.classList.contains("native-inline-emoji-line")).toBe(true);
    expect(richText?.classList.contains("leading-6")).toBe(true);
    expect(richText?.classList.contains("leading-relaxed")).toBe(false);
    expect(testRoot.container.querySelector(".emoji-only-message")).toBeNull();
  });
});
