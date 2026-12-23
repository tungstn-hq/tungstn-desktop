import MarkdownIt from "markdown-it";
import Token from "markdown-it/lib/token.mjs";
import { escapeHtml, renderMatrixCustomEmoji, renderMatrixMentionAnchor, renderSafeLinkOpen } from "./matrix-html";
import { applyPlainTextReplacements, type PlainTextReplacement } from "./plain-text";
import { composerAutolinkPlugin } from "./plugins/autolink";
import { composerCustomEmojiPlugin, COMPOSER_CUSTOM_EMOJI_TOKEN, readCustomEmojiTokenMeta } from "./plugins/custom-emoji";
import { composerMentionPlugin, COMPOSER_MENTION_TOKEN, readMentionTokenMeta } from "./plugins/mention";
import { composerSpoilerPlugin, COMPOSER_SPOILER_TOKEN } from "./plugins/spoiler";
import { composerUrlSourceSpansPlugin, type ComposerUrlSourceSpan } from "./plugins/url-source-spans";
import type {
    ComposerMarkdownItEnv,
    ComposerRichTextContext,
    ComposerRichTextDocument,
    ComposerRichTextDriver,
    MarkdownItFactory,
} from "./types";

interface MarkdownItComposerDocument extends ComposerRichTextDocument {
    input: string;
    tokens: Token[];
    env: ComposerMarkdownItEnv;
    hasFormatting: boolean;
}

const PLAIN_TOKEN_TYPES = new Set([
    "paragraph_open",
    "paragraph_close",
    "inline",
    "text",
    "softbreak",
]);

function createMarkdownIt(): MarkdownIt {
    const md = MarkdownIt("commonmark", {
        html: false,
        breaks: true,
        linkify: false,
        typographer: false,
    });

    md.disable(["image"], true);
    md.enable(["strikethrough"], true);
    md.use(composerSpoilerPlugin);
    md.use(composerMentionPlugin);
    md.use(composerCustomEmojiPlugin);
    md.use(composerAutolinkPlugin);
    md.use(composerUrlSourceSpansPlugin);
    configureRenderer(md);

    return md;
}

function renderFenceLikeToken(token: Token, includeLanguageClass: boolean): string {
    const language = includeLanguageClass
        ? token.info.trim().split(/\s+/)[0]?.toLowerCase() ?? ""
        : "";
    const languageClass = language ? ` class="language-${escapeHtml(language)}"` : "";
    const content = token.content.replace(/\n$/, "");
    return `<pre><code${languageClass}>${escapeHtml(content)}</code></pre>`;
}

function nextVisibleToken(tokens: readonly Token[], idx: number): Token | undefined {
    return tokens.slice(idx + 1).find((token) => !token.hidden);
}

function renderListClose(tokens: readonly Token[], idx: number, tag: "ol" | "ul"): string {
    const current = tokens[idx];
    const next = nextVisibleToken(tokens, idx);
    const spacer = current && next?.type === "paragraph_open" && next.level === current.level
        ? "<br>"
        : "";
    return `</${tag}>${spacer}`;
}

function configureRenderer(md: MarkdownIt): void {
    md.renderer.rules.text = (tokens, idx) => escapeHtml(tokens[idx]?.content ?? "");
    md.renderer.rules.text_special = (tokens, idx) => escapeHtml(tokens[idx]?.content ?? "");
    md.renderer.rules.softbreak = () => "<br>";
    md.renderer.rules.hardbreak = () => "<br>";
    md.renderer.rules.paragraph_open = () => "";
    md.renderer.rules.paragraph_close = (tokens, idx) => {
        const current = tokens[idx];
        if (!current || current.hidden) return "";
        const next = nextVisibleToken(tokens, idx);
        return next?.type === "paragraph_open" && next.level === current.level ? "<br><br>" : "";
    };
    md.renderer.rules.fence = (tokens, idx) => renderFenceLikeToken(tokens[idx] ?? new Token("fence", "code", 0), true);
    md.renderer.rules.code_block = (tokens, idx) => renderFenceLikeToken(tokens[idx] ?? new Token("code_block", "code", 0), false);
    md.renderer.rules.code_inline = (tokens, idx) => `<code>${escapeHtml(tokens[idx]?.content ?? "")}</code>`;
    md.renderer.rules.link_open = (tokens, idx) => {
        const token = tokens[idx];
        return renderSafeLinkOpen(token?.attrGet("href") ?? "", token?.attrGet("title") ?? null);
    };
    md.renderer.rules.link_close = () => "</a>";
    md.renderer.rules.blockquote_open = () => "<blockquote>";
    md.renderer.rules.blockquote_close = () => "</blockquote>";
    md.renderer.rules.bullet_list_open = () => "<ul>";
    md.renderer.rules.bullet_list_close = (tokens, idx) => renderListClose(tokens, idx, "ul");
    md.renderer.rules.ordered_list_open = (tokens, idx) => {
        const token = tokens[idx];
        const start = token?.attrGet("start");
        return start ? `<ol start="${escapeHtml(start)}">` : "<ol>";
    };
    md.renderer.rules.ordered_list_close = (tokens, idx) => renderListClose(tokens, idx, "ol");
    md.renderer.rules.list_item_open = () => "<li>";
    md.renderer.rules.list_item_close = () => "</li>";
    md.renderer.rules.s_open = () => "<del>";
    md.renderer.rules.s_close = () => "</del>";
    md.renderer.rules[COMPOSER_MENTION_TOKEN] = (tokens, idx) => {
        const meta = readMentionTokenMeta(tokens[idx] ?? new Token(COMPOSER_MENTION_TOKEN, "a", 0));
        return meta ? renderMatrixMentionAnchor(meta.userId, meta.label) : "";
    };
    md.renderer.rules[COMPOSER_CUSTOM_EMOJI_TOKEN] = (tokens, idx) => {
        const meta = readCustomEmojiTokenMeta(tokens[idx] ?? new Token(COMPOSER_CUSTOM_EMOJI_TOKEN, "img", 0));
        return meta ? renderMatrixCustomEmoji(meta.emoji) : "";
    };
    md.renderer.rules[COMPOSER_SPOILER_TOKEN] = (tokens, idx) => (
        `<span data-mx-spoiler>${escapeHtml(tokens[idx]?.content ?? "")}</span>`
    );
}

function asMarkdownItDocument(document: ComposerRichTextDocument): MarkdownItComposerDocument {
    return document as MarkdownItComposerDocument;
}

function tokenHasSemanticFormatting(token: Token): boolean {
    if (!PLAIN_TOKEN_TYPES.has(token.type)) return true;
    return token.children?.some(tokenHasSemanticFormatting) ?? false;
}

function getLineStartOffsets(input: string): number[] {
    const offsets = [0];
    for (let index = 0; index < input.length; index += 1) {
        if (input.charCodeAt(index) === 0x0A) offsets.push(index + 1);
    }
    return offsets;
}

function getLineRangeEnd(input: string, lineStartOffsets: readonly number[], line: number): number {
    return lineStartOffsets[line] ?? input.length;
}

function buildInlineSourceMap(source: string, content: string, sourceOffset: number): number[] | null {
    const sourceMap: number[] = [];
    let sourceCursor = 0;

    for (let contentIndex = 0; contentIndex < content.length; contentIndex += 1) {
        const char = content[contentIndex];
        if (char === undefined) return null;

        const sourceIndex = source.indexOf(char, sourceCursor);
        if (sourceIndex < 0) return null;

        sourceMap[contentIndex] = sourceOffset + sourceIndex;
        sourceCursor = sourceIndex + 1;
    }

    return sourceMap;
}

function collectMentionReplacementsFromInlineToken(
    input: string,
    inlineToken: Token,
    lineStartOffsets: readonly number[],
): PlainTextReplacement[] {
    if (!inlineToken.children || !inlineToken.map) return [];

    const sourceStart = lineStartOffsets[inlineToken.map[0]] ?? 0;
    const sourceEnd = getLineRangeEnd(input, lineStartOffsets, inlineToken.map[1]);
    const source = input.slice(sourceStart, sourceEnd);
    const sourceMap = buildInlineSourceMap(source, inlineToken.content, sourceStart);
    if (!sourceMap) return [];

    const replacements: PlainTextReplacement[] = [];
    for (const child of inlineToken.children) {
        const meta = readMentionTokenMeta(child);
        if (!meta) continue;

        const start = sourceMap[meta.start];
        if (start === undefined) continue;

        const contiguousEnd = start + meta.raw.length;
        const mappedLastCharacter = sourceMap[meta.end - 1];
        const mappedEnd = mappedLastCharacter !== undefined ? mappedLastCharacter + 1 : contiguousEnd;
        const end = input.slice(start, contiguousEnd) === meta.raw ? contiguousEnd : mappedEnd;
        if (input.slice(start, end) !== meta.raw) continue;

        replacements.push({ start, end, value: meta.label });
    }

    return replacements;
}

function collectMentionReplacements(document: MarkdownItComposerDocument): PlainTextReplacement[] {
    const lineStartOffsets = getLineStartOffsets(document.input);
    return document.tokens.flatMap((token) => (
        token.type === "inline"
            ? collectMentionReplacementsFromInlineToken(document.input, token, lineStartOffsets)
            : []
    ));
}

function collectMentionIds(tokens: readonly Token[]): string[] {
    const mentionedUserIds: string[] = [];
    const seen = new Set<string>();

    for (const token of tokens) {
        const meta = readMentionTokenMeta(token);
        if (meta && !seen.has(meta.userId)) {
            seen.add(meta.userId);
            mentionedUserIds.push(meta.userId);
        }
        if (token.children) {
            for (const userId of collectMentionIds(token.children)) {
                if (seen.has(userId)) continue;
                seen.add(userId);
                mentionedUserIds.push(userId);
            }
        }
    }

    return mentionedUserIds;
}

export class MarkdownItComposerRichTextDriver implements ComposerRichTextDriver {
    private readonly markdown: MarkdownIt;

    constructor(markdownItFactory: MarkdownItFactory = createMarkdownIt) {
        this.markdown = markdownItFactory();
    }

    parse(input: string, context: ComposerRichTextContext): ComposerRichTextDocument {
        const env: ComposerMarkdownItEnv = { composerContext: context };
        const tokens = this.markdown.parse(input, env);
        return {
            input,
            tokens,
            env,
            hasFormatting: tokens.some(tokenHasSemanticFormatting),
        } as MarkdownItComposerDocument;
    }

    collectUrlSourceSpans(input: string, context: ComposerRichTextContext): ComposerUrlSourceSpan[] {
        const urlSourceSpans: ComposerUrlSourceSpan[] = [];
        this.markdown.parse(input, { composerContext: context, urlSourceSpans });
        return urlSourceSpans;
    }

    renderHtml(document: ComposerRichTextDocument): string | null {
        const markdownItDocument = asMarkdownItDocument(document);
        if (!markdownItDocument.hasFormatting) return null;

        const html = this.markdown.renderer
            .render(markdownItDocument.tokens, this.markdown.options, markdownItDocument.env)
            .replace(/\n+$/g, "");

        return html.length > 0 ? html : null;
    }

    renderPlain(document: ComposerRichTextDocument): string {
        const markdownItDocument = asMarkdownItDocument(document);
        return applyPlainTextReplacements(
            markdownItDocument.input,
            collectMentionReplacements(markdownItDocument),
        );
    }

    collectMentionedUserIds(document: ComposerRichTextDocument): string[] {
        return collectMentionIds(asMarkdownItDocument(document).tokens);
    }
}

export function createMarkdownItComposerRichTextDriver(
    markdownItFactory?: MarkdownItFactory,
): ComposerRichTextDriver {
    return new MarkdownItComposerRichTextDriver(markdownItFactory);
}
