// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { enhanceRichTextHtml } from "./highlight";

describe("enhanceRichTextHtml", () => {
    it("annotates code blocks with the highlighted language", () => {
        const html = '<pre><code class="language-ts">const foo = "bar";</code></pre>';

        const result = enhanceRichTextHtml("highlight:test:ts", html);

        expect(result).toContain("mx-code-block");
        expect(result).toContain('data-code-language="ts"');
        expect(result).toContain('class="language-ts hljs"');
    });

    it("adds the detected language for auto-highlighted blocks", () => {
        const html = "<pre><code>{\"foo\":\"bar\"}</code></pre>";

        const result = enhanceRichTextHtml("highlight:test:auto", html);

        expect(result).toContain("mx-code-block");
        expect(result).toMatch(/data-code-language="[^"]+"/);
    });

    it("uses explicit php language fences instead of auto-detecting bash", () => {
        const html = enhanceRichTextHtml(
            "highlight:test:php",
            '<pre><code class="language-php">&lt;?php echo "hi"; ?&gt;</code></pre>',
        );

        expect(html).toContain('data-code-language="php"');
        expect(html).toContain("language-php");
        expect(html).not.toContain('data-code-language="bash"');
    });

    it("keeps markdown fences labeled as markdown aliases", () => {
        const html = enhanceRichTextHtml(
            "highlight:test:md",
            '<pre><code class="language-md"># Title</code></pre>',
        );

        expect(html).toContain('data-code-language="md"');
        expect(html).toContain("language-md");
        expect(html).not.toContain('data-code-language="bash"');
    });

    it("marks Matrix spoiler spans as focusable spoilers", () => {
        const html = '<span data-mx-spoiler="">hidden</span>';

        const result = enhanceRichTextHtml("highlight:test:spoiler", html);

        expect(result).toContain("data-mx-spoiler");
        expect(result).toContain("mx-spoiler");
        expect(result).toContain('tabindex="0"');
    });
});
