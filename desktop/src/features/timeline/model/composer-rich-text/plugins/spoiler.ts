import type MarkdownIt from "markdown-it";
import type StateInline from "markdown-it/lib/rules_inline/state_inline.mjs";
import type Token from "markdown-it/lib/token.mjs";

export const COMPOSER_SPOILER_TOKEN = "composer_spoiler";

export interface ComposerSpoilerTokenMeta {
    start: number;
    end: number;
    raw: string;
}

function isTextTerminator(code: number): boolean {
    switch (code) {
        case 0x0A:
        case 0x21:
        case 0x23:
        case 0x24:
        case 0x25:
        case 0x26:
        case 0x2A:
        case 0x2B:
        case 0x2D:
        case 0x3A:
        case 0x3C:
        case 0x3D:
        case 0x3E:
        case 0x40:
        case 0x5B:
        case 0x5C:
        case 0x5D:
        case 0x5E:
        case 0x5F:
        case 0x60:
        case 0x7B:
        case 0x7C:
        case 0x7D:
        case 0x7E:
            return true;
        default:
            return false;
    }
}

function textWithSpoilerTerminatorRule(state: StateInline, silent: boolean): boolean {
    let pos = state.pos;

    while (pos < state.posMax) {
        const code = state.src.charCodeAt(pos);
        if (isTextTerminator(code)) break;
        pos += 1;
    }

    if (pos === state.pos) return false;
    if (!silent) state.pending += state.src.slice(state.pos, pos);
    state.pos = pos;
    return true;
}

function spoilerRule(state: StateInline, silent: boolean): boolean {
    if (
        state.src.charCodeAt(state.pos) !== 0x7C
        || state.src.charCodeAt(state.pos + 1) !== 0x7C
    ) {
        return false;
    }

    const contentStart = state.pos + 2;
    const contentEnd = state.src.indexOf("||", contentStart);
    if (contentEnd < contentStart) return false;

    if (!silent) {
        const raw = state.src.slice(state.pos, contentEnd + 2);
        const token = state.push(COMPOSER_SPOILER_TOKEN, "span", 0);
        token.content = state.src.slice(contentStart, contentEnd);
        token.meta = {
            start: state.pos,
            end: contentEnd + 2,
            raw,
        } satisfies ComposerSpoilerTokenMeta;
    }

    state.pos = contentEnd + 2;
    return true;
}

export function readSpoilerTokenMeta(token: Token): ComposerSpoilerTokenMeta | null {
    if (token.type !== COMPOSER_SPOILER_TOKEN) return null;
    const meta = token.meta as ComposerSpoilerTokenMeta;
    if (!meta?.raw) return null;
    return meta;
}

export function composerSpoilerPlugin(md: MarkdownIt): void {
    md.inline.ruler.at("text", textWithSpoilerTerminatorRule);
    md.inline.ruler.before("text", "composer_spoiler", spoilerRule);
}
