import { enhanceRichTextHtml } from "../../rich-text/highlight";
import { processMentionsHtml, type MentionContext } from "../../rich-text/process-mentions";
import { sanitizeHtmlCached } from "../../rich-text/sanitize";
import { cleanMessageAnchors } from "../../model/url-cleanup/clean-message-anchors";
import { DEFAULT_URL_CLEANUP_POLICY, urlCleanupPolicyKey, type UrlCleanupPolicy } from "../../model/url-cleanup/policy";
import {
    hasMessageLinkCandidate,
    linkifyEscapedPlainTextHtml,
    linkifyMessageHtml,
} from "./message-body-linkify";
import { formattedBodyLooksLikePlainText } from "../url-preview-utils";

export { formattedBodyLooksLikePlainText };

const MATRIX_CUSTOM_HTML_FORMAT = "org.matrix.custom.html";
const MESSAGE_BODY_RENDER_CACHE_MAX = 1000;
const MESSAGE_BODY_RENDER_PIPELINE_VERSION = "url-cleanup-v1";

export interface MessageBodyRenderInput {
    urlCleanupPolicy?: UrlCleanupPolicy;
    cachePrefix: string;
    eventId: string;
    body: string;
    formattedBody: string | null;
    format?: string | null;
    fallbackEmoticonHtml: string | null;
    mentionCtx: MentionContext;
}

export type MessageBodyRenderResult =
    | { kind: "rich"; html: string }
    | { kind: "plain"; body: string };

const messageBodyRenderCache = new Map<string, MessageBodyRenderResult>();

function stripMatrixReplyFallback(html: string): string {
    if (!/<mx-reply[\s>]/i.test(html)) return html;

    if (typeof document === "undefined") {
        return html.replace(/<mx-reply[\s\S]*?<\/mx-reply>/gi, "");
    }

    const template = document.createElement("template");
    template.innerHTML = html;
    template.content.querySelectorAll("mx-reply").forEach((node) => node.remove());
    return template.innerHTML;
}

function richTextHtmlHasRenderableContent(html: string): boolean {
    if (typeof document === "undefined") {
        return html.replace(/<[^>]*>/g, "").trim().length > 0;
    }

    const template = document.createElement("template");
    template.innerHTML = html;
    if ((template.content.textContent ?? "").trim().length > 0) return true;
    return Boolean(template.content.querySelector("img, hr"));
}

function escapeHtmlText(value: string): string {
    return value.replace(/[&<>"']/g, (char) => {
        switch (char) {
            case "&":
                return "&amp;";
            case "<":
                return "&lt;";
            case ">":
                return "&gt;";
            case "\"":
                return "&quot;";
            case "'":
                return "&#39;";
            default:
                return char;
        }
    });
}

function escapedPlainTextToHtml(value: string): string {
    return escapeHtmlText(value).replace(/\r\n?|\n/g, "<br>");
}

function isBareHtmlTagSpan(value: string): boolean {
    return /^<\/?[a-z][\w:-]*\s*\/?>$/i.test(value);
}

function escapeBodyLiteralAngleSpans(body: string, formattedBody: string): string {
    const literalSpans = Array.from(new Set(body.match(/<[^>\n]+>/g) ?? []));
    if (literalSpans.length === 0) return formattedBody;

    let escaped = formattedBody;
    for (const span of literalSpans) {
        const escapedSpan = escapeHtmlText(span);
        if (isBareHtmlTagSpan(span) && escaped.includes(escapedSpan)) continue;
        escaped = escaped.replaceAll(span, escapedSpan);
    }
    return escaped;
}

function mentionCacheKey(ctx: MentionContext): string {
    return `${ctx.selfUserId ?? ""}:${ctx.roomMention}:${ctx.mentionedUserIds.join(",")}`;
}

function renderCacheKey(input: MessageBodyRenderInput): string {
    return [
        MESSAGE_BODY_RENDER_PIPELINE_VERSION,
        urlCleanupPolicyKey(input.urlCleanupPolicy ?? DEFAULT_URL_CLEANUP_POLICY),
        input.cachePrefix,
        input.eventId,
        input.body,
        input.formattedBody ?? "",
        input.format ?? "",
        input.fallbackEmoticonHtml ?? "",
        mentionCacheKey(input.mentionCtx),
    ].join("\u001f");
}

function setRenderCache(cacheKey: string, result: MessageBodyRenderResult): MessageBodyRenderResult {
    messageBodyRenderCache.set(cacheKey, result);
    if (messageBodyRenderCache.size > MESSAGE_BODY_RENDER_CACHE_MAX) {
        const oldest = messageBodyRenderCache.keys().next().value;
        if (oldest) messageBodyRenderCache.delete(oldest);
    }
    return result;
}

function finalizeRichHtml(cacheKey: string, unsafeHtml: string, mentionCtx: MentionContext, policy: UrlCleanupPolicy): string | null {
    const sanitized = stripMatrixReplyFallback(sanitizeHtmlCached(cacheKey, unsafeHtml));
    if (!richTextHtmlHasRenderableContent(sanitized)) return null;
    return processMentionsHtml(
        enhanceRichTextHtml(`${cacheKey}:${urlCleanupPolicyKey(policy)}`, cleanMessageAnchors(sanitized, policy)),
        mentionCtx,
    );
}

function shouldUseFormattedBody(input: MessageBodyRenderInput): boolean {
    if (!input.formattedBody) return false;
    if (formattedBodyLooksLikePlainText(input.body, input.formattedBody)) return false;
    return input.format === undefined || input.format === MATRIX_CUSTOM_HTML_FORMAT;
}

export function renderMessageBody(input: MessageBodyRenderInput): MessageBodyRenderResult {
    const policy = input.urlCleanupPolicy ?? DEFAULT_URL_CLEANUP_POLICY;
    const resultCacheKey = renderCacheKey(input);
    const cached = messageBodyRenderCache.get(resultCacheKey);
    if (cached) return cached;

    if (shouldUseFormattedBody(input)) {
        const escapedFormattedBody = escapeBodyLiteralAngleSpans(input.body, input.formattedBody!);
        const linkified = linkifyMessageHtml(escapedFormattedBody, policy);
        const cacheKey = `${input.cachePrefix}:${input.eventId}:${MESSAGE_BODY_RENDER_PIPELINE_VERSION}:formatted:${linkified}`;
        const html = finalizeRichHtml(cacheKey, linkified, input.mentionCtx, policy);
        if (html !== null) {
            return setRenderCache(resultCacheKey, { kind: "rich", html });
        }
    }

    if (input.fallbackEmoticonHtml) {
        const linkified = linkifyMessageHtml(input.fallbackEmoticonHtml, policy);
        const cacheKey = `${input.cachePrefix}:${input.eventId}:${MESSAGE_BODY_RENDER_PIPELINE_VERSION}:emoticon:${linkified}`;
        const html = finalizeRichHtml(cacheKey, linkified, input.mentionCtx, policy);
        if (html !== null) {
            return setRenderCache(resultCacheKey, { kind: "rich", html });
        }
    }

    if (!hasMessageLinkCandidate(input.body)) {
        return setRenderCache(resultCacheKey, { kind: "plain", body: input.body });
    }

    const escapedHtml = escapedPlainTextToHtml(input.body);
    const linkified = linkifyEscapedPlainTextHtml(escapedHtml, policy);
    const cacheKey = `${input.cachePrefix}:${input.eventId}:${MESSAGE_BODY_RENDER_PIPELINE_VERSION}:plain:${linkified}`;
    const html = finalizeRichHtml(cacheKey, linkified, input.mentionCtx, policy);
    return setRenderCache(resultCacheKey, html === null
        ? { kind: "plain", body: input.body }
        : { kind: "rich", html });
}
