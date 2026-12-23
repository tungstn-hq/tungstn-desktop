import type MarkdownIt from "markdown-it";

declare const composerRichTextDocumentBrand: unique symbol;

export interface ComposerMessagePayload {
    body: string;
    formattedBody: string | null;
    mentionedUserIds: string[];
}

export interface ComposerCustomEmoji {
    shortcode: string;
    url: string;
    title: string;
}

export interface ComposerMentionMember {
    label: string;
}

export interface ComposerRichTextContext {
    membersByUserId: ReadonlyMap<string, ComposerMentionMember>;
    customEmojiByShortcode: ReadonlyMap<string, ComposerCustomEmoji>;
    normalizeUrl(rawUrl: string): string | null;
}

export type ComposerRichTextDocument = {
    readonly [composerRichTextDocumentBrand]: never;
};

export interface ComposerRichTextDriver {
    parse(input: string, context: ComposerRichTextContext): ComposerRichTextDocument;
    renderHtml(document: ComposerRichTextDocument): string | null;
    renderPlain(document: ComposerRichTextDocument): string;
    collectMentionedUserIds(document: ComposerRichTextDocument): string[];
}

export type MarkdownItFactory = () => MarkdownIt;

export interface ComposerMarkdownItEnv {
    composerContext: ComposerRichTextContext;
}
