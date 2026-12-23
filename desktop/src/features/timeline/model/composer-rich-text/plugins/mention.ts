import type MarkdownIt from "markdown-it";
import type StateInline from "markdown-it/lib/rules_inline/state_inline.mjs";
import type Token from "markdown-it/lib/token.mjs";
import { charAt, getComposerContext, isBoundaryAfter, isBoundaryBefore, isInsideLink } from "./shared";

export const COMPOSER_MENTION_TOKEN = "composer_mention";

export interface ComposerMentionTokenMeta {
    start: number;
    end: number;
    raw: string;
    userId: string;
    label: string;
}

function getMentionMeta(token: Token): ComposerMentionTokenMeta | null {
    if (token.type !== COMPOSER_MENTION_TOKEN) return null;
    return token.meta as ComposerMentionTokenMeta;
}

export function readMentionTokenMeta(token: Token): ComposerMentionTokenMeta | null {
    const meta = getMentionMeta(token);
    if (!meta || !meta.raw || !meta.userId) return null;
    return meta;
}

function mentionRule(state: StateInline, silent: boolean): boolean {
    if (isInsideLink(state) || state.src.charCodeAt(state.pos) !== 0x40) return false;

    const context = getComposerContext(state.env);
    if (!context || context.membersByUserId.size === 0) return false;

    const memberEntries = Array.from(context.membersByUserId.entries())
        .sort(([left], [right]) => right.length - left.length);

    for (const [userId, member] of memberEntries) {
        if (!state.src.startsWith(userId, state.pos)) continue;

        const start = state.pos;
        const end = start + userId.length;
        if (
            !isBoundaryBefore(charAt(state.src, start - 1))
            || !isBoundaryAfter(charAt(state.src, end))
        ) {
            continue;
        }

        if (!silent) {
            const token = state.push(COMPOSER_MENTION_TOKEN, "a", 0);
            token.content = member.label;
            token.meta = {
                start,
                end,
                raw: userId,
                userId,
                label: member.label,
            } satisfies ComposerMentionTokenMeta;
        }

        state.pos = end;
        return true;
    }

    return false;
}

export function composerMentionPlugin(md: MarkdownIt): void {
    md.inline.ruler.before("emphasis", "composer_mention", mentionRule);
}
