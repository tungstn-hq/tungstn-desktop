import { isMxcUrl } from "@/shared/media-thumbnail-cache-url";

const CUSTOM_EMOJI_SHORTCODE_PATTERN = /^:([A-Za-z0-9_+\-]+):$/;
const BARE_CUSTOM_EMOJI_SHORTCODE_PATTERN = /^([A-Za-z0-9_+\-]+)$/;
const CUSTOM_EMOJI_SHORTCODE_ONLY_TEXT_PATTERN = /^(?::[A-Za-z0-9_+\-]+:\s*)+$/;

export function customEmojiShortcodeFromLabel(
  value: string | null | undefined,
  options: { allowBareShortcode?: boolean } = {},
): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;

  const shortcode = CUSTOM_EMOJI_SHORTCODE_PATTERN.exec(trimmed)?.[1];
  if (shortcode) return shortcode;

  if (!options.allowBareShortcode) return null;
  return BARE_CUSTOM_EMOJI_SHORTCODE_PATTERN.exec(trimmed)?.[1] ?? null;
}

export function isCustomEmojiShortcodeOnlyText(value: string): boolean {
  return CUSTOM_EMOJI_SHORTCODE_ONLY_TEXT_PATTERN.test(value.trim());
}

export function customEmojiShortcodeFromImageElement(
  image: Pick<Element, "getAttribute">,
  options: { allowBareShortcode?: boolean } = {},
): string | null {
  for (const attribute of ["alt", "title"] as const) {
    const shortcode = customEmojiShortcodeFromLabel(image.getAttribute(attribute), options);
    if (shortcode) return shortcode;
  }

  return null;
}

export function isCustomEmojiImageElement(
  image: Pick<Element, "getAttribute" | "hasAttribute">,
  options: {
    allowBareShortcode?: boolean;
    requireMxc?: boolean;
    requireShortcode?: boolean;
  } = {},
): boolean {
  if (options.requireMxc !== false && !isMxcUrl(image.getAttribute("src")?.trim())) return false;
  if (customEmojiShortcodeFromImageElement(image, options)) return true;
  return options.requireShortcode !== true && image.hasAttribute("data-mx-emoticon");
}
