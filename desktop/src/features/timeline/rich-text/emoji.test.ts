// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import {
  getEmojiOnlyHtmlCount,
  getEmojiOnlyTextCount,
  isEmojiOnlyHtml,
  LARGE_EMOJI_MAX_COUNT,
  NATIVE_INLINE_EMOJI_CLASSNAMES,
  NATIVE_INLINE_EMOJI_GLYPH_CLASSNAMES,
  NATIVE_LARGE_EMOJI_CLASSNAMES,
  NATIVE_LARGE_EMOJI_INNER_CLASSNAMES,
  splitNativeEmojiText,
  wrapNativeLargeEmojiInHtml,
  wrapNativeInlineEmojiInHtml,
} from "./emoji";

describe("isEmojiOnlyHtml", () => {
  it("treats formatted custom emoji images as emoji-only content", () => {
    expect(isEmojiOnlyHtml(
      '<img data-mx-emoticon="true" src="mxc://example.org/tungstn" alt=":tungstn:" title=":tungstn:">',
    )).toBe(true);
  });

  it("treats legacy shortcode-shaped mxc images as emoji-only content", () => {
    expect(isEmojiOnlyHtml(
      '<img src="mxc://example.org/tungstn" alt=":tungstn:" title=":tungstn:">',
    )).toBe(true);
  });

  it("allows native emoji and custom emoji to be mixed", () => {
    expect(isEmojiOnlyHtml(
      '🔥 <img src="mxc://example.org/tungstn" alt=":tungstn:" title=":tungstn:">',
    )).toBe(true);
  });

  it("allows whitespace and line breaks between custom emoji", () => {
    expect(isEmojiOnlyHtml(
      '<img src="mxc://example.org/a" alt=":a:" title=":a:"> <img src="mxc://example.org/b" alt=":b:" title=":b:"> <img src="mxc://example.org/c" alt=":c:" title=":c:">',
    )).toBe(true);
    expect(isEmojiOnlyHtml(
      '<img src="mxc://example.org/a" alt=":a:" title=":a:"><br><img src="mxc://example.org/b" alt=":b:" title=":b:">',
    )).toBe(true);
  });

  it("rejects non-custom images and surrounding text", () => {
    expect(isEmojiOnlyHtml(
      '<img src="https://example.org/tungstn.png" alt=":tungstn:" title=":tungstn:">',
    )).toBe(false);
    expect(isEmojiOnlyHtml(
      '<img src="mxc://example.org/tungstn" alt="tungstn">',
    )).toBe(false);
    expect(isEmojiOnlyHtml(
      'hello <img src="mxc://example.org/tungstn" alt=":tungstn:" title=":tungstn:">',
    )).toBe(false);
  });
});

describe("emoji-only counting", () => {
  it("counts native emoji graphemes and ignores whitespace", () => {
    expect(getEmojiOnlyTextCount("👨‍👩‍👧‍👦 ↔️ 🇮🇸")).toBe(3);
    expect(getEmojiOnlyTextCount("😃".repeat(LARGE_EMOJI_MAX_COUNT))).toBe(LARGE_EMOJI_MAX_COUNT);
  });

  it("returns null when text or html is not emoji-only", () => {
    expect(getEmojiOnlyTextCount("😃 test")).toBeNull();
    expect(getEmojiOnlyHtmlCount("hello <img src=\"mxc://example.org/a\" alt=\":a:\" title=\":a:\">")).toBeNull();
  });

  it("counts mixed native and custom emoji-only html", () => {
    expect(getEmojiOnlyHtmlCount(
      '🔥 <img src="mxc://example.org/a" alt=":a:" title=":a:"><br><img data-mx-emoticon="true" src="mxc://example.org/b" alt=":b:" title=":b:">',
    )).toBe(3);
  });
});

describe("splitNativeEmojiText", () => {
  it("splits native emoji graphemes from surrounding text", () => {
    expect(splitNativeEmojiText("live love laugh 😀")).toEqual([
      { kind: "text", value: "live love laugh " },
      { kind: "emoji", value: "😀" },
    ]);
  });

  it("keeps adjacent non-emoji text grouped", () => {
    expect(splitNativeEmojiText("hi 🔥 ok 😆")).toEqual([
      { kind: "text", value: "hi " },
      { kind: "emoji", value: "🔥" },
      { kind: "text", value: " ok " },
      { kind: "emoji", value: "😆" },
    ]);
  });
});

describe("wrapNativeInlineEmojiInHtml", () => {
  it("wraps native emoji in rich text nodes with a 2-span structure preserving exact textContent", () => {
    const wrapped = wrapNativeInlineEmojiInHtml("<p>troep 😀</p>");
    expect(wrapped).toBe(
      `<p>troep <span class="${NATIVE_INLINE_EMOJI_CLASSNAMES}"><span class="${NATIVE_INLINE_EMOJI_GLYPH_CLASSNAMES}">😀</span></span></p>`,
    );

    const template = document.createElement("template");
    template.innerHTML = wrapped;
    expect(template.content.textContent).toBe("troep 😀");
  });

  it("does not wrap emoji inside code blocks", () => {
    expect(wrapNativeInlineEmojiInHtml("<p>ok 😀 <code>keep 😀</code></p>")).toBe(
      `<p>ok <span class="${NATIVE_INLINE_EMOJI_CLASSNAMES}"><span class="${NATIVE_INLINE_EMOJI_GLYPH_CLASSNAMES}">😀</span></span> <code>keep 😀</code></p>`,
    );
  });
});

describe("wrapNativeLargeEmojiInHtml", () => {
  it("wraps native emoji in 48px large emoji boxes", () => {
    expect(wrapNativeLargeEmojiInHtml("💯 <img src=\"mxc://example.org/a\" alt=\":a:\" title=\":a:\">")).toBe(
      `<span class="${NATIVE_LARGE_EMOJI_CLASSNAMES}"><span class="${NATIVE_LARGE_EMOJI_INNER_CLASSNAMES}">💯</span></span> <img src="mxc://example.org/a" alt=":a:" title=":a:">`,
    );
  });
});
