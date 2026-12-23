import { describe, expect, it } from "vitest";
import { linkifyMessageHtml } from "./message-body-linkify";

describe("message body linkification", () => {
    it("linkifies only explicit http and https URLs", () => {
        const html = linkifyMessageHtml("see https://example.org/path and http://example.com");
        const anchors = Array.from(html.matchAll(/<a\b[^>]*href="([^"]+)"/g), (match) => match[1]);

        expect(anchors).toEqual(["https://example.org/path", "http://example.com"]);
        expect(html).toContain('data-linkified="true"');
    });

    it("does not linkify bare domains or dangerous schemes", () => {
        const html = linkifyMessageHtml("example.org javascript:alert(1) ftp://example.org");

        expect(html).not.toContain("<a ");
    });

    it("does not nest links in existing anchors", () => {
        const html = linkifyMessageHtml('<a href="https://example.org">https://example.org</a>');

        expect(html).toBe('<a href="https://example.org">https://example.org</a>');
    });

    it("does not linkify URLs inside code or pre tags", () => {
        const html = linkifyMessageHtml("<code>https://example.org</code><pre><code>https://example.com</code></pre>");

        expect(html).toBe("<code>https://example.org</code><pre><code>https://example.com</code></pre>");
    });

    it("keeps trailing punctuation outside generated links", () => {
        const html = linkifyMessageHtml("open https://example.org/path.");

        expect(html).toContain('<a href="https://example.org/path" data-linkified="true">https://example.org/path</a>.');
    });
});
