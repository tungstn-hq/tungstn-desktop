import { isCustomEmojiImageElement } from "./custom-emoji-html";

export const NATIVE_INLINE_EMOJI_CLASS = "native-inline-emoji";
export const NATIVE_INLINE_EMOJI_LINE_CLASS = "native-inline-emoji-line";
export const NATIVE_LARGE_EMOJI_CLASS = "native-large-emoji";
export const NATIVE_INLINE_EMOJI_CLASSNAMES = `${NATIVE_INLINE_EMOJI_CLASS} relative inline-block size-6 align-[calc(0.5cap-0.75rem)]`;
export const NATIVE_INLINE_EMOJI_GLYPH_CLASSNAMES = "absolute inset-0 place-self-center whitespace-nowrap text-[1.125rem] leading-none [text-box:trim-both_cap_alphabetic]";
export const NATIVE_INLINE_EMOJI_LINE_CLASSNAMES = `${NATIVE_INLINE_EMOJI_LINE_CLASS} leading-6`;
export const NATIVE_LARGE_EMOJI_INNER_CLASSNAMES = "inline-flex size-full items-center justify-center overflow-hidden text-emoji-lg leading-none";
export const NATIVE_LARGE_EMOJI_CLASSNAMES = `${NATIVE_LARGE_EMOJI_CLASS} inline-flex size-12 items-center justify-center align-middle`;
export const LARGE_EMOJI_MAX_COUNT = 30;

const emojiSegmenter = typeof Intl !== "undefined" && "Segmenter" in Intl
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;
const NATIVE_EMOJI_PATTERN = /\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]\uFE0F?\u20E3/u;

export interface NativeEmojiTextPart {
  kind: "text" | "emoji";
  value: string;
}

function isEmojiGrapheme(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return NATIVE_EMOJI_PATTERN.test(trimmed);
}

function segmentText(value: string): string[] {
  return emojiSegmenter
    ? [...emojiSegmenter.segment(value)].map((entry) => entry.segment)
    : Array.from(value);
}

export function splitNativeEmojiGraphemes(value: string): string[] {
  return segmentText(value).filter(isEmojiGrapheme);
}

export function splitNativeEmojiText(value: string): NativeEmojiTextPart[] {
  if (!NATIVE_EMOJI_PATTERN.test(value)) return [{ kind: "text", value }];

  const segments = segmentText(value);
  const parts: NativeEmojiTextPart[] = [];

  for (const segment of segments) {
    const kind = isEmojiGrapheme(segment) ? "emoji" : "text";
    const previous = parts.at(-1);
    if (previous?.kind === kind) {
      previous.value += segment;
      continue;
    }
    parts.push({ kind, value: segment });
  }

  return parts.length > 0 ? parts : [{ kind: "text", value }];
}

export function hasNativeInlineEmojiText(value: string): boolean {
  return splitNativeEmojiText(value).some((part) => part.kind === "emoji");
}

function shouldSkipNativeEmojiWrapping(node: Text): boolean {
  const parent = node.parentElement;
  return Boolean(parent?.closest(`code, pre, kbd, samp, .${NATIVE_INLINE_EMOJI_CLASS}, .${NATIVE_LARGE_EMOJI_CLASS}`));
}

function wrapNativeEmojiInHtml(
  html: string,
  buildEmojiNode: (value: string, document: Document) => HTMLElement,
): string {
  if (!NATIVE_EMOJI_PATTERN.test(html) || typeof document === "undefined") return html;

  const template = document.createElement("template");
  template.innerHTML = html;
  const showText = typeof NodeFilter !== "undefined" ? NodeFilter.SHOW_TEXT : 4;
  const walker = document.createTreeWalker(template.content, showText);
  const textNodes: Text[] = [];

  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node instanceof Text && !shouldSkipNativeEmojiWrapping(node)) {
      textNodes.push(node);
    }
  }

  for (const node of textNodes) {
    const parts = splitNativeEmojiText(node.textContent ?? "");
    if (!parts.some((part) => part.kind === "emoji")) continue;

    const fragment = document.createDocumentFragment();
    for (const part of parts) {
      if (part.kind === "text") {
        fragment.append(document.createTextNode(part.value));
        continue;
      }

      for (const emoji of splitNativeEmojiGraphemes(part.value)) {
        fragment.append(buildEmojiNode(emoji, document));
      }
    }
    node.replaceWith(fragment);
  }

  return template.innerHTML;
}

export function wrapNativeInlineEmojiInHtml(html: string): string {
  return wrapNativeEmojiInHtml(html, (value, document) => {
    const outer = document.createElement("span");
    outer.className = NATIVE_INLINE_EMOJI_CLASSNAMES;

    const inner = document.createElement("span");
    inner.className = NATIVE_INLINE_EMOJI_GLYPH_CLASSNAMES;
    inner.textContent = value;
    outer.append(inner);

    return outer;
  });
}

export function wrapNativeLargeEmojiInHtml(html: string): string {
  return wrapNativeEmojiInHtml(html, (value, document) => {
    const outer = document.createElement("span");
    outer.className = NATIVE_LARGE_EMOJI_CLASSNAMES;

    const inner = document.createElement("span");
    inner.className = NATIVE_LARGE_EMOJI_INNER_CLASSNAMES;
    inner.textContent = value;
    outer.append(inner);

    return outer;
  });
}

export function getEmojiOnlyTextCount(value: string): number | null {
  const segments = segmentText(value);

  let emojiCount = 0;
  for (const segment of segments) {
    if (!segment.trim()) continue;
    if (!isEmojiGrapheme(segment)) return null;
    emojiCount += 1;
  }

  return emojiCount > 0 ? emojiCount : null;
}

export function isEmojiOnlyText(value: string): boolean {
  return getEmojiOnlyTextCount(value) !== null;
}

export function getEmojiOnlyHtmlCount(html: string): number | null {
  if (typeof DOMParser === "undefined") return null;
  const document = new DOMParser().parseFromString(html, "text/html");
  const body = document.body;
  if (!body) return null;

  let emojiCount = 0;
  for (const node of Array.from(body.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? "";
      if (!text.trim()) continue;
      const textEmojiCount = getEmojiOnlyTextCount(text);
      if (textEmojiCount === null) return null;
      emojiCount += textEmojiCount;
      continue;
    }

    if (!(node instanceof HTMLElement)) return null;
    if (node.tagName === "BR") continue;
    if (
      node.tagName === "IMG"
      && isCustomEmojiImageElement(node, {
        requireMxc: true,
      })
    ) {
      emojiCount += 1;
      continue;
    }

    return null;
  }

  return emojiCount > 0 ? emojiCount : null;
}

export function isEmojiOnlyHtml(html: string): boolean {
  return getEmojiOnlyHtmlCount(html) !== null;
}
