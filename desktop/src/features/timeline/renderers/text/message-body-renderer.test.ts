// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import type { MentionContext } from "../../rich-text/process-mentions";
import { renderMessageBody } from "./message-body-renderer";

const mentionCtx: MentionContext = {
    selfUserId: null,
    mentionedUserIds: [],
    roomMention: false,
};

function renderBody(params: {
    body: string;
    formattedBody?: string | null;
    format?: string | null;
}) {
    return renderMessageBody({
        cachePrefix: "test",
        eventId: Math.random().toString(36),
        body: params.body,
        formattedBody: params.formattedBody ?? null,
        format: params.format ?? null,
        fallbackEmoticonHtml: null,
        mentionCtx,
    });
}

function richHtml(result: ReturnType<typeof renderBody>): string {
    expect(result.kind).toBe("rich");
    return result.kind === "rich" ? result.html : "";
}

describe("message body renderer", () => {
    it("keeps plain text messages without URL candidates on the plain path", () => {
        const result = renderBody({ body: "hello example.org" });

        expect(result).toEqual({ kind: "plain", body: "hello example.org" });
    });

    it("promotes plain text with one explicit URL to rich HTML", () => {
        const html = richHtml(renderBody({ body: "see https://example.org/path" }));

        expect(html).toContain('<a href="https://example.org/path" data-linkified="true">https://example.org/path</a>');
    });

    it("promotes plain text with two explicit URLs to rich HTML", () => {
        const html = richHtml(renderBody({ body: "https://a.example/ and https://b.example/" }));
        const doc = new DOMParser().parseFromString(html, "text/html");

        expect(Array.from(doc.querySelectorAll("a"), (anchor) => anchor.getAttribute("href"))).toEqual([
            "https://a.example/",
            "https://b.example/",
        ]);
    });

    it("preserves plain text newlines as rich text line breaks when promoted", () => {
        const html = richHtml(renderBody({ body: "first\nhttps://example.org" }));

        expect(html).toContain("first<br>");
        expect(html).toContain('<a href="https://example.org" data-linkified="true">https://example.org</a>');
    });

    it("linkifies bare URLs in formatted HTML with br tags", () => {
        const html = richHtml(renderBody({
            body: "first\nhttps://example.org",
            formattedBody: "first<br>https://example.org",
            format: "org.matrix.custom.html",
        }));

        expect(html).toContain("first<br>");
        expect(html).toContain('<a href="https://example.org" data-linkified="true">https://example.org</a>');
    });

    it("linkifies bare URLs inside formatted paragraphs", () => {
        const html = richHtml(renderBody({
            body: "https://example.org",
            formattedBody: "<p>https://example.org</p>",
            format: "org.matrix.custom.html",
        }));

        expect(html).toContain('<p><a href="https://example.org" data-linkified="true">https://example.org</a></p>');
    });

    it("preserves blockquotes while linkifying URLs inside and outside quote text", () => {
        const html = richHtml(renderBody({
            body: "quoted https://quoted.example\nhttps://outside.example",
            formattedBody: "<blockquote>quoted https://quoted.example</blockquote><p>https://outside.example</p>",
            format: "org.matrix.custom.html",
        }));
        const doc = new DOMParser().parseFromString(html, "text/html");

        expect(doc.querySelector("blockquote")).not.toBeNull();
        expect(Array.from(doc.querySelectorAll("a"), (anchor) => anchor.getAttribute("href"))).toEqual([
            "https://quoted.example",
            "https://outside.example",
        ]);
    });

    it("does not rewrite existing anchors or URLs in code blocks", () => {
        const html = richHtml(renderBody({
            body: "docs https://example.org code https://code.example",
            formattedBody: '<a href="https://example.org">docs</a> <code>https://code.example</code>',
            format: "org.matrix.custom.html",
        }));
        const doc = new DOMParser().parseFromString(html, "text/html");

        expect(doc.querySelectorAll("a")).toHaveLength(1);
        expect(doc.querySelector("a")?.textContent).toBe("docs");
        expect(doc.querySelector("code")?.textContent).toBe("https://code.example");
    });

    it("does not linkify bare domains or dangerous schemes", () => {
        const result = renderBody({ body: "example.org javascript:alert(1)" });

        expect(result).toEqual({ kind: "plain", body: "example.org javascript:alert(1)" });
    });
});
