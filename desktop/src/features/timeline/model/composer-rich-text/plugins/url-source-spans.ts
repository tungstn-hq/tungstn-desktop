import type MarkdownIt from "markdown-it";
import type StateBlock from "markdown-it/lib/rules_block/state_block.mjs";
import type Token from "markdown-it/lib/token.mjs";
import paragraph from "markdown-it/lib/rules_block/paragraph.mjs";
import heading from "markdown-it/lib/rules_block/heading.mjs";
import lheading from "markdown-it/lib/rules_block/lheading.mjs";
import reference from "markdown-it/lib/rules_block/reference.mjs";
import link from "markdown-it/lib/rules_inline/link.mjs";
import backticks from "markdown-it/lib/rules_inline/backticks.mjs";
import autolink from "markdown-it/lib/rules_inline/autolink.mjs";
import { find } from "linkifyjs";

export interface ComposerUrlSourceSpan {
    start: number;
    end: number;
    url: string;
    markdownEscapes: boolean;
}

export interface ComposerUrlSourceEnv {
    urlSourceSpans?: ComposerUrlSourceSpan[];
}

interface Destination {
    source: string;
    start: number;
    end: number;
    url: string;
}

// Called while blockquote/list rules still have their live bMarks/tShift.
// Map complete source lines, then require every URL span to be contiguous and
// byte-identical. Never locate a URL by searching rendered HTML or href text.
function blockSourceMap(state: StateBlock, content: string, startLine: number): number[] | null {
    const map: number[] = [];
    let line = startLine;
    for (const part of content.split("\n")) {
        const start = state.bMarks[line];
        const end = state.eMarks[line];
        if (start === undefined || end === undefined) return null;
        const sourceLine = state.src.slice(start, end);
        const offset = sourceLine.indexOf(part);
        if (offset < 0) return null;
        for (let i = 0; i < part.length; i += 1) map.push(start + offset + i);
        map.push(end);
        line += 1;
    }
    return map;
}

function recordSpan(
    spans: ComposerUrlSourceSpan[],
    source: string,
    map: number[] | null,
    destination: Destination,
    markdownEscapes: boolean,
): void {
    const start = map?.[destination.start];
    const last = map?.[destination.end - 1];
    if (start === undefined || last === undefined) return;
    const raw = destination.source.slice(destination.start, destination.end);
    if (source.slice(start, last + 1) !== raw) return;
    spans.push({ start, end: last + 1, url: destination.url, markdownEscapes });
}

export function composerUrlSourceSpansPlugin(md: MarkdownIt): void {
    const maps = new WeakMap<Token, number[] | null>();
    let destinations: Destination[] | null = null;
    let protectedInline: Array<[number, number]> | null = null;
    const parseDestination = md.helpers.parseLinkDestination;
    md.helpers.parseLinkDestination = (source, start, max) => {
        const result = parseDestination(source, start, max);
        if (destinations && result.ok) {
            const angle = source[start] === "<";
            destinations.push({ source, start: start + (angle ? 1 : 0), end: result.pos - (angle ? 1 : 0), url: result.str });
        }
        return result;
    };

    for (const [name, rule, alt] of [
        ["paragraph", paragraph, []],
        ["heading", heading, ["paragraph", "reference", "blockquote"]],
        ["lheading", lheading, []],
    ] as const) {
        md.block.ruler.at(name, (state, start, end, silent) => {
            const before = state.tokens.length;
            const accepted = rule(state, start, end, silent);
            if (accepted && !silent && (state.env as ComposerUrlSourceEnv).urlSourceSpans) {
                for (const token of state.tokens.slice(before)) {
                    if (token.type === "inline" && token.map) maps.set(token, blockSourceMap(state, token.content, token.map[0]));
                }
            }
            return accepted;
        }, { alt: [...alt] });
    }

    md.block.ruler.at("reference", (state, start, end, silent) => {
        const spans = (state.env as ComposerUrlSourceEnv).urlSourceSpans;
        if (!spans || silent) return reference(state, start, end, silent);
        const previous = destinations;
        const found: Destination[] = [];
        destinations = found;
        try {
            const accepted = reference(state, start, end, silent);
            if (accepted) {
                for (const destination of found) {
                    if (destination.source === state.src) {
                        spans.push({
                            start: destination.start,
                            end: destination.end,
                            url: destination.url,
                            markdownEscapes: true,
                        });
                    } else {
                        recordSpan(spans, state.src, blockSourceMap(state, destination.source, start), destination, true);
                    }
                }
            }
            return accepted;
        } finally { destinations = previous; }
    });

    for (const [name, rule] of [["link", link], ["backticks", backticks], ["autolink", autolink]] as const) {
        md.inline.ruler.at(name, (state, silent) => {
            if (!protectedInline || silent) return rule(state, silent);
            const start = state.pos;
            const before = state.tokens.length;
            const previous = destinations;
            const found: Destination[] = [];
            destinations = found;
            try {
                const accepted = rule(state, silent);
                if (accepted) {
                    protectedInline.push([start, state.pos]);
                    const href = state.tokens.slice(before).find((token) => token.type === "link_open")?.attrGet("href");
                    if (name === "autolink" && href) {
                        previous?.push({ source: state.src, start: start + 1, end: state.pos - 1, url: state.src.slice(start + 1, state.pos - 1) });
                    } else if (name === "link") {
                        previous?.push(...found.filter((destination) => md.normalizeLink(destination.url) === href));
                    }
                }
                return accepted;
            } finally { destinations = previous; }
        });
    }

    // The standard core inline rule has no source offsets. Retain its behavior
    // while associating each inline parse with the metadata captured above.
    md.core.ruler.at("inline", (state) => {
        const spans = (state.env as ComposerUrlSourceEnv).urlSourceSpans;
        for (const token of state.tokens) {
            if (token.type !== "inline" || !token.children) continue;
            if (!spans) {
                md.inline.parse(token.content, md, state.env, token.children);
                continue;
            }
            const found: Destination[] = [];
            const excluded: Array<[number, number]> = [];
            destinations = found;
            protectedInline = excluded;
            try { md.inline.parse(token.content, md, state.env, token.children); } finally {
                destinations = null;
                protectedInline = null;
            }
            const map = maps.get(token) ?? null;
            for (const destination of found) recordSpan(spans, state.src, map, destination, true);
            for (const match of find(token.content, "url")) {
                if (!/^https?:\/\//i.test(match.value)) continue;
                if (excluded.some(([start, end]) => match.start < end && match.end > start)) continue;
                recordSpan(spans, state.src, map, { source: token.content, start: match.start, end: match.end, url: match.value }, false);
            }
        }
    });
}
