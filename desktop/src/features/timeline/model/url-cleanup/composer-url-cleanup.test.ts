import { describe, expect, it } from "vitest";
import type { MemberInfo } from "@/core/types";
import { cleanComposerPaste, cleanComposerSource } from "./composer-url-cleanup";
import { buildComposerMessagePayload } from "../composer-rich-text/payload-builder";
import { DEFAULT_URL_CLEANUP_POLICY as on, DISABLED_URL_CLEANUP_POLICY as off } from "./policy";

const dirty = "https://example.org/p?id=1&utm_source=chat";
const clean = "https://example.org/p?id=1";

describe("composer URL source spans", () => {
    it.each([
        [dirty, clean],
        [`🙂 (${dirty}), hello`, `🙂 (${clean}), hello`],
        [`[documentation](${dirty} "title")`, `[documentation](${clean} "title")`],
        [`[${dirty}](${dirty})`, `[${dirty}](${clean})`],
        [`[**bold**](<${dirty}>)`, `[**bold**](<${clean}>)`],
        [`<${dirty}>`, `<${clean}>`],
        [`[docs][ref]\n\n[ref]: <${dirty}> "title"`, `[docs][ref]\n\n[ref]: <${clean}> "title"`],
        [`> [docs][ref]\n>\n> [ref]: ${dirty}`, `> [docs][ref]\n>\n> [ref]: ${clean}`],
        [`> - ${dirty}\n>   ${dirty}`, `> - ${clean}\n>   ${clean}`],
        [`# ${dirty} #`, `# ${clean} #`],
        [`${dirty}\n----`, `${clean}\n----`],
        [`\`${dirty}\` ${dirty}`, `\`${dirty}\` ${clean}`],
        [`\`\`\`text\n${dirty}\n\`\`\`\n${dirty}`, `\`\`\`text\n${dirty}\n\`\`\`\n${clean}`],
        [`    ${dirty}\n\n${dirty}`, `    ${dirty}\n\n${clean}`],
        [`>     ${dirty}\n>\n> ${dirty}`, `>     ${dirty}\n>\n> ${clean}`],
        [`hello\r\n${dirty}`, `hello\r\n${clean}`],
        [`[docs](https://example.org/a\\(b\\)?x=a&amp;utm_source=z&amp;id=2)`, `[docs](https://example.org/a\\(b\\)?x=a&amp;id=2)`],
    ])("preserves surrounding Markdown: %s", (input, expected) => {
        expect(cleanComposerSource(input, on)).toBe(expected);
        expect(cleanComposerSource(expected, on)).toBe(expected);
        expect(cleanComposerSource(input, off)).toBe(input);
    });

    it("builds both bodies from the same cleaned source", () => {
        const result = buildComposerMessagePayload(`[docs](${dirty}) ${dirty}`, []);
        expect(result.body).toBe(`[docs](${clean}) ${clean}`);
        expect(result.formattedBody).toContain(`href="${clean}"`);
        expect(result.formattedBody).not.toContain("utm_source");
    });

    it("calculates mention offsets from cleaned source and preserves custom emoji resources", () => {
        const members = [{ user_id: "@alice:example.org", display_name: "Alice" }] as MemberInfo[];
        const emoji = new Map([["wave", { shortcode: "wave", url: "mxc://example.org/wave", title: ":wave:" }]]);
        const result = buildComposerMessagePayload(`${dirty} @alice:example.org :wave:`, members, emoji);
        expect(result.body).toBe(`${clean} Alice :wave:`);
        expect(result.mentionedUserIds).toEqual(["@alice:example.org"]);
        expect(result.formattedBody).toContain('<a href="https://matrix.to/#/@alice:example.org">Alice</a>');
        expect(result.formattedBody).toContain('src="mxc://example.org/wave"');
        expect(result.formattedBody).not.toContain("utm_source");
    });

    it("uses surrounding paste context without changing unrelated URLs", () => {
        const draft = `${dirty}\n\`code: \` end`;
        const cursor = draft.indexOf("` end");
        expect(cleanComposerPaste(draft, dirty, cursor, cursor, 2000, on)).toEqual({ value: draft.slice(0, cursor) + dirty + draft.slice(cursor), cursor: cursor + dirty.length });
        const prefix = `${dirty}\n🙂 `;
        expect(cleanComposerPaste(prefix, dirty, prefix.length, prefix.length, 2000, on)).toEqual({ value: prefix + clean, cursor: prefix.length + clean.length });
        expect(cleanComposerPaste("https://example.org/p?id=1", "&utm_source=x", clean.length, clean.length, 2000, on)).toEqual({ value: clean, cursor: clean.length });
        expect(cleanComposerPaste("🙂 old end", dirty, 3, 6, 2000, on)).toEqual({ value: `🙂 ${clean} end`, cursor: 3 + clean.length });
        expect(cleanComposerPaste("", dirty, 0, 0, 10, on)).toEqual({ value: clean.slice(0, 10), cursor: 10 });
        const middle = "https://example.org/?utm_source=&id=42#fragment";
        const middleCursor = middle.indexOf("&id");
        expect(cleanComposerPaste(middle, "chat", middleCursor, middleCursor, 2000, on)).toEqual({
            value: "https://example.org/?id=42#fragment",
            cursor: "https://example.org/?".length,
        });
    });
});
