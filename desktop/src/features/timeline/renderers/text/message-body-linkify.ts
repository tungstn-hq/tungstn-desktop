import linkifyHtml from "linkify-html";
import type { MultiToken, Opts } from "linkifyjs";
import { cleanTrackingUrl } from "../../model/url-cleanup/clean-tracking-url";
import { DEFAULT_URL_CLEANUP_POLICY, type UrlCleanupPolicy } from "../../model/url-cleanup/policy";

const HTTP_URL_CANDIDATE_RE = /\bhttps?:\/\//i;
const MATRIX_EVENT_CANDIDATE_RE = /\bmatrix:(?:(?:roomid|room|r)\/[^/\s<>"']+\/(?:event|e)|(?:event|e)\/[^/\s<>"']+\/(?:roomid|room|r))\/[^\s<>"']+/g;
const LINKIFY_IGNORE_TAGS = ["a", "pre", "code"] as const;

function isHttpUrlCandidate(rawValue: string): boolean {
    if (!HTTP_URL_CANDIDATE_RE.test(rawValue)) return false;

    try {
        const parsed = new URL(rawValue);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
        return false;
    }
}

const MESSAGE_LINKIFY_OPTIONS: Opts = {
    ignoreTags: [...LINKIFY_IGNORE_TAGS],
    validate: (value: string, type: string, token: MultiToken) => (
        type === "url"
        && isHttpUrlCandidate(value)
        && isHttpUrlCandidate(token.toHref("https"))
    ),
    attributes: {
        "data-linkified": "true",
    },
};

export function hasMessageLinkCandidate(value: string): boolean {
    return HTTP_URL_CANDIDATE_RE.test(value) || /\bmatrix:(?:roomid|room|r|event|e)\//.test(value);
}

function linkifyMatrixEvents(html: string): string {
    if (!html.includes("matrix:") || typeof document === "undefined") return html;
    const template = document.createElement("template");
    template.innerHTML = html;
    const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    while (walker.nextNode()) nodes.push(walker.currentNode as Text);
    for (const node of nodes) {
        if (node.parentElement?.closest("a, pre, code")) continue;
        const value = node.data;
        const matches = [...value.matchAll(MATRIX_EVENT_CANDIDATE_RE)];
        if (!matches.length) continue;
        const fragment = document.createDocumentFragment();
        let offset = 0;
        for (const match of matches) {
            fragment.append(value.slice(offset, match.index));
            const anchor = document.createElement("a");
            anchor.textContent = match[0];
            anchor.setAttribute("href", match[0]);
            anchor.dataset.linkified = "true";
            fragment.append(anchor);
            offset = match.index + match[0].length;
        }
        fragment.append(value.slice(offset));
        node.replaceWith(fragment);
    }
    return template.innerHTML;
}

export function linkifyMessageHtml(html: string, policy: UrlCleanupPolicy = DEFAULT_URL_CLEANUP_POLICY): string {
    if (!hasMessageLinkCandidate(html)) return html;
    return linkifyMatrixEvents(linkifyHtml(html, {
        ...MESSAGE_LINKIFY_OPTIONS,
        format: (value) => cleanTrackingUrl(value, policy).url,
        formatHref: (href) => cleanTrackingUrl(href, policy).url,
    }));
}

export function linkifyEscapedPlainTextHtml(html: string, policy: UrlCleanupPolicy = DEFAULT_URL_CLEANUP_POLICY): string {
    return linkifyMessageHtml(html, policy);
}
