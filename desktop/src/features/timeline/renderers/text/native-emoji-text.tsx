import type { ReactNode } from "react";
import {
    LARGE_EMOJI_MAX_COUNT,
    NATIVE_INLINE_EMOJI_CLASSNAMES,
    NATIVE_INLINE_EMOJI_GLYPH_CLASSNAMES,
    NATIVE_LARGE_EMOJI_CLASSNAMES,
    NATIVE_LARGE_EMOJI_INNER_CLASSNAMES,
    splitNativeEmojiGraphemes,
    splitNativeEmojiText,
} from "../../rich-text/emoji";

export const EMOJI_ONLY_MESSAGE_CLASS = "emoji-only-message";
export const EMOJI_ONLY_MESSAGE_CLASSNAMES = `${EMOJI_ONLY_MESSAGE_CLASS} leading-none`;

export function shouldRenderLargeEmoji(emojiCount: number | null): boolean {
    return emojiCount !== null && emojiCount <= LARGE_EMOJI_MAX_COUNT;
}

export function renderNativeInlineEmojiText(text: string): ReactNode {
    const parts = splitNativeEmojiText(text);
    if (!parts.some((part) => part.kind === "emoji")) return text;

    const nodes: ReactNode[] = [];
    let emojiIndex = 0;
    parts.forEach((part, partIndex) => {
        if (part.kind === "text") {
            nodes.push(part.value);
            return;
        }

        splitNativeEmojiGraphemes(part.value).forEach((emoji) => {
            emojiIndex += 1;
            nodes.push(
                <span key={`emoji-${partIndex}-${emojiIndex}`} className={NATIVE_INLINE_EMOJI_CLASSNAMES}>
                    <span className={NATIVE_INLINE_EMOJI_GLYPH_CLASSNAMES}>{emoji}</span>
                </span>,
            );
        });
    });

    return nodes;
}

export function renderNativeLargeEmojiText(text: string): ReactNode {
    const parts = splitNativeEmojiText(text);
    if (!parts.some((part) => part.kind === "emoji")) return text;

    const nodes: ReactNode[] = [];
    let emojiIndex = 0;
    parts.forEach((part, partIndex) => {
        if (part.kind === "text") {
            nodes.push(part.value);
            return;
        }

        splitNativeEmojiGraphemes(part.value).forEach((emoji) => {
            emojiIndex += 1;
            nodes.push(
                <span key={`large-emoji-${partIndex}-${emojiIndex}`} className={NATIVE_LARGE_EMOJI_CLASSNAMES}>
                    <span className={NATIVE_LARGE_EMOJI_INNER_CLASSNAMES}>{emoji}</span>
                </span>,
            );
        });
    });

    return nodes;
}
