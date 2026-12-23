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
import { TextMessage } from "./text-message";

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

    const emoji = testRoot.container.querySelector<HTMLSpanElement>(".native-inline-emoji");
    expect(emoji?.textContent).toBe("😀");
    expect(emoji?.classList.contains("size-6")).toBe(true);
    expect(emoji?.classList.contains("text-xl")).toBe(true);
    expect(emoji?.classList.contains("align-middle")).toBe(true);
    expect(emoji?.closest("p")?.classList.contains("native-inline-emoji-line")).toBe(true);
    expect(emoji?.closest("p")?.classList.contains("leading-6")).toBe(true);
    expect(testRoot.container.querySelector(".emoji-only-message")).toBeNull();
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
    expect(testRoot.container.querySelectorAll(".native-inline-emoji")).toHaveLength(LARGE_EMOJI_MAX_COUNT + 1);
    expect(emoji?.textContent).toBe("😆");
    expect(emoji?.classList.contains("text-xl")).toBe(true);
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

    const emoji = testRoot.container.querySelector<HTMLSpanElement>(".native-inline-emoji");
    expect(emoji?.textContent).toBe("😀");
    expect(emoji?.classList.contains("size-6")).toBe(true);
    expect(emoji?.classList.contains("text-xl")).toBe(true);
    expect(emoji?.classList.contains("align-middle")).toBe(true);
    expect(emoji?.closest(".rich-text")?.classList.contains("native-inline-emoji-line")).toBe(true);
    expect(emoji?.closest(".rich-text")?.classList.contains("leading-6")).toBe(true);
    expect(testRoot.container.querySelector(".emoji-only-message")).toBeNull();
  });
});
