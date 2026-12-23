import { unescapeAll } from "markdown-it/lib/common/utils.mjs";
import { MarkdownItComposerRichTextDriver } from "../composer-rich-text/markdown-it-driver";
import { applyPlainTextReplacements, type PlainTextReplacement } from "../composer-rich-text/plain-text";
import type { ComposerRichTextContext } from "../composer-rich-text/types";
import { cleanTrackingUrl } from "./clean-tracking-url";
import type { UrlCleanupPolicy } from "./policy";

const driver = new MarkdownItComposerRichTextDriver();
const context: ComposerRichTextContext = {
    membersByUserId: new Map(),
    customEmojiByShortcode: new Map(),
    normalizeUrl: (url) => /^https?:\/\//i.test(url) ? url : null,
};

function normalizeSource(input: string): { text: string; offsets: number[] } {
    let text = "";
    const offsets: number[] = [];
    for (let index = 0; index < input.length; index += 1) {
        offsets.push(index);
        const char = input[index]!;
        text += char === "\r" ? "\n" : char === "\0" ? "\uFFFD" : char;
        if (char === "\r" && input[index + 1] === "\n") index += 1;
    }
    offsets.push(input.length);
    return { text, offsets };
}

interface UrlReplacement extends PlainTextReplacement {
    retainedRanges: Array<[number, number]>;
}

/** Retain source ranges so escapes, entities and the paste caret survive. */
function cleanedDestination(raw: string, decoded: string, cleaned: string, markdownEscapes: boolean) {
    const offsets: number[] = [];
    let value = "";
    for (let index = 0; index < raw.length;) {
        let piece = raw[index]!;
        if (markdownEscapes && piece === "\\" && index + 1 < raw.length) {
            const pair = raw.slice(index, index + 2);
            if (unescapeAll(pair) !== pair) piece = pair;
        } else if (markdownEscapes && piece === "&") {
            piece = raw.slice(index).match(/^&(?:#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/)?.[0] ?? piece;
        }
        const unescaped = markdownEscapes ? unescapeAll(piece) : piece;
        for (let i = 0; i < unescaped.length; i += 1) offsets.push(index);
        value += unescaped;
        index += piece.length;
    }
    offsets.push(raw.length);
    if (value !== decoded) return { value: raw, retainedRanges: [[0, raw.length]] as Array<[number, number]> };
    const retainedRanges: Array<[number, number]> = [];
    const retain = (start: number, end: number) => {
        retainedRanges.push([offsets[start]!, offsets[end]!]);
    };
    const fragmentStart = decoded.indexOf("#");
    const end = fragmentStart < 0 ? decoded.length : fragmentStart;
    const queryStart = decoded.indexOf("?");
    const cleanedEnd = cleaned.indexOf("#") < 0 ? cleaned.length : cleaned.indexOf("#");
    const navigation = cleaned.slice(0, cleanedEnd);
    if (!navigation.includes("?")) {
        retain(0, queryStart);
    } else {
        const retained = navigation.slice(queryStart + 1).split("&");
        const parts = decoded.slice(queryStart + 1, end).split("&");
        let cursor = queryStart + 1;
        let retainedIndex = 0;
        retain(0, cursor);
        for (const part of parts) {
            if (retainedIndex < retained.length && part === retained[retainedIndex]) {
                if (retainedIndex > 0) retain(cursor - 1, cursor);
                retain(cursor, cursor + part.length);
                retainedIndex += 1;
            }
            cursor += part.length + 1;
        }
    }
    retain(end, decoded.length);
    return { value: retainedRanges.map(([start, finish]) => raw.slice(start, finish)).join(""), retainedRanges };
}

export function composerUrlReplacements(input: string, policy: UrlCleanupPolicy): UrlReplacement[] {
    if (!policy.enabled || !/https?:\/\//i.test(input)) return [];
    const normalized = normalizeSource(input);
    const spans = driver.collectUrlSourceSpans(normalized.text, context);
    const replacements: UrlReplacement[] = [];
    for (const span of spans) {
        const result = cleanTrackingUrl(span.url, policy);
        if (!result.changed) continue;
        const start = normalized.offsets[span.start];
        const end = normalized.offsets[span.end];
        if (start === undefined || end === undefined) continue;
        const raw = input.slice(start, end);
        const destination = cleanedDestination(raw, span.url, result.url, span.markdownEscapes);
        if (destination.value !== raw) replacements.push({ start, end, ...destination });
    }
    return replacements;
}

export function cleanComposerSource(input: string, policy: UrlCleanupPolicy): string {
    return applyPlainTextReplacements(input, composerUrlReplacements(input, policy));
}

export function cleanComposerPaste(
    draft: string,
    insertion: string,
    start: number,
    end: number,
    maxLength: number,
    policy: UrlCleanupPolicy,
): { value: string; cursor: number } {
    const input = draft.slice(0, start) + insertion + draft.slice(end);
    const insertionEnd = start + insertion.length;
    const replacements = composerUrlReplacements(input, policy)
        .filter((replacement) => replacement.start < insertionEnd && replacement.end > start);
    let cursor = insertionEnd;
    for (const replacement of replacements) {
        if (replacement.end <= insertionEnd) cursor += replacement.value.length - (replacement.end - replacement.start);
        else if (replacement.start < insertionEnd) {
            // Paste may complete a URL across the selection boundary. Keep the
            // caret within that replacement, before any following draft text.
            const offset = insertionEnd - replacement.start;
            const retainedBeforeCaret = replacement.retainedRanges.reduce((length, [from, to]) => (
                length + Math.max(0, Math.min(offset, to) - from)
            ), 0);
            cursor += retainedBeforeCaret - offset;
        }
    }
    const value = applyPlainTextReplacements(input, replacements).slice(0, maxLength);
    return { value, cursor: Math.max(0, Math.min(cursor, value.length)) };
}
