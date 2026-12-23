import type MarkdownIt from "markdown-it";
import type StateInline from "markdown-it/lib/rules_inline/state_inline.mjs";
import { getComposerContext, isInsideLink } from "./shared";

const SCHEME_RE = /(?:^|[^a-z0-9.+-])(https?)$/i;
const URL_CANDIDATE_RE = /^https?:\/\/[^\s<>()]+/i;

function trimUrlCandidate(value: string): string {
    return value.replace(/[),.;!?]+$/g, "");
}

function autolinkRule(state: StateInline, silent: boolean): boolean {
    if (
        isInsideLink(state)
        || state.src.charCodeAt(state.pos) !== 0x3A
        || state.src.charCodeAt(state.pos + 1) !== 0x2F
        || state.src.charCodeAt(state.pos + 2) !== 0x2F
    ) {
        return false;
    }

    const context = getComposerContext(state.env);
    if (!context) return false;

    const schemeMatch = state.pending.match(SCHEME_RE);
    const scheme = schemeMatch?.[1];
    if (!scheme) return false;

    const start = state.pos - scheme.length;
    const candidate = state.src.slice(start).match(URL_CANDIDATE_RE)?.[0];
    if (!candidate) return false;

    const trimmed = trimUrlCandidate(candidate);
    const normalized = context.normalizeUrl(trimmed);
    if (!normalized) return false;

    if (!silent) {
        state.pending = state.pending.slice(0, -scheme.length);

        const tokenOpen = state.push("link_open", "a", 1);
        tokenOpen.attrs = [["href", normalized]];
        tokenOpen.markup = "composer_autolink";
        tokenOpen.info = "auto";

        const tokenText = state.push("text", "", 0);
        tokenText.content = normalized;

        const tokenClose = state.push("link_close", "a", -1);
        tokenClose.markup = "composer_autolink";
        tokenClose.info = "auto";
    }

    state.pos += trimmed.length - scheme.length;
    return true;
}

export function composerAutolinkPlugin(md: MarkdownIt): void {
    md.inline.ruler.before("linkify", "composer_autolink", autolinkRule);
}
