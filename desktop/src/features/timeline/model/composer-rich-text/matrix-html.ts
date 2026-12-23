import type { ComposerCustomEmoji } from "./types";

const CUSTOM_EMOJI_HTML_HEIGHT = 32;

export function escapeHtml(value: string): string {
    return value
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll("\"", "&quot;")
        .replaceAll("'", "&#39;");
}

export function renderMatrixMentionAnchor(userId: string, label: string): string {
    return `<a href="https://matrix.to/#/${escapeHtml(userId)}">${escapeHtml(label)}</a>`;
}

export function renderMatrixCustomEmoji(emoji: ComposerCustomEmoji): string {
    const title = escapeHtml(emoji.title);
    return `<img data-mx-emoticon="true" src="${escapeHtml(emoji.url)}" alt="${title}" title="${title}" height="${CUSTOM_EMOJI_HTML_HEIGHT}">`;
}

export function renderSafeLinkOpen(href: string, title: string | null = null): string {
    const titleAttribute = title ? ` title="${escapeHtml(title)}"` : "";
    return `<a href="${escapeHtml(href)}"${titleAttribute}>`;
}
