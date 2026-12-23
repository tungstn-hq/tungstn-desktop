import type MarkdownIt from "markdown-it";
import type StateInline from "markdown-it/lib/rules_inline/state_inline.mjs";
import type Token from "markdown-it/lib/token.mjs";
import type { ComposerCustomEmoji } from "../types";
import { getComposerContext, isInsideLink } from "./shared";

export const COMPOSER_CUSTOM_EMOJI_TOKEN = "composer_custom_emoji";

const SHORTCODE_PATTERN = /^[A-Za-z0-9_+\-]+$/;

export interface ComposerCustomEmojiTokenMeta {
    start: number;
    end: number;
    raw: string;
    emoji: ComposerCustomEmoji;
}

export function readCustomEmojiTokenMeta(token: Token): ComposerCustomEmojiTokenMeta | null {
    if (token.type !== COMPOSER_CUSTOM_EMOJI_TOKEN) return null;
    const meta = token.meta as ComposerCustomEmojiTokenMeta;
    if (!meta?.emoji || !meta.raw) return null;
    return meta;
}

function customEmojiRule(state: StateInline, silent: boolean): boolean {
    if (isInsideLink(state) || state.src.charCodeAt(state.pos) !== 0x3A) return false;

    const context = getComposerContext(state.env);
    if (!context || context.customEmojiByShortcode.size === 0) return false;

    const end = state.src.indexOf(":", state.pos + 1);
    if (end < 0) return false;

    const shortcode = state.src.slice(state.pos + 1, end);
    if (!SHORTCODE_PATTERN.test(shortcode)) return false;

    const emoji = context.customEmojiByShortcode.get(shortcode);
    if (!emoji) return false;

    if (!silent) {
        const raw = state.src.slice(state.pos, end + 1);
        const token = state.push(COMPOSER_CUSTOM_EMOJI_TOKEN, "img", 0);
        token.content = raw;
        token.meta = {
            start: state.pos,
            end: end + 1,
            raw,
            emoji,
        } satisfies ComposerCustomEmojiTokenMeta;
    }

    state.pos = end + 1;
    return true;
}

export function composerCustomEmojiPlugin(md: MarkdownIt): void {
    md.inline.ruler.before("emphasis", "composer_custom_emoji", customEmojiRule);
}
