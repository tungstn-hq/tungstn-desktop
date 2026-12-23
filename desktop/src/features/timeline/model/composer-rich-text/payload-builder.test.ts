import { describe, expect, it } from "vitest";
import { buildComposerMessagePayload } from "./payload-builder";
import type { ComposerRichTextDocument, ComposerRichTextDriver } from "./types";
import type { ComposerCustomEmoji } from "./types";

describe("composer rich text payload builder", () => {
    const members = [
        {
            user_id: "@alice:example.com",
            display_name: "Alice",
            avatar_url: null,
            role: "Member" as const,
            presence: "Unknown" as const,
            power_level: 0,
            is_creator: false,
        },
        {
            user_id: "@bob:example.com",
            display_name: "Bob",
            avatar_url: null,
            role: "Member" as const,
            presence: "Unknown" as const,
            power_level: 0,
            is_creator: false,
        },
    ];

    it("accepts an injectable rich text driver", () => {
        const document = {} as ComposerRichTextDocument;
        const calls: string[] = [];
        const driver: ComposerRichTextDriver = {
            parse(input, context) {
                calls.push(input);
                expect(context.membersByUserId.get("@alice:example.com")?.label).toBe("Alice");
                return document;
            },
            renderHtml(parsedDocument) {
                expect(parsedDocument).toBe(document);
                return "<strong>formatted</strong>";
            },
            renderPlain(parsedDocument) {
                expect(parsedDocument).toBe(document);
                return "plain";
            },
            collectMentionedUserIds(parsedDocument) {
                expect(parsedDocument).toBe(document);
                return ["@alice:example.com"];
            },
        };

        expect(buildComposerMessagePayload("raw", members, new Map(), { driver })).toEqual({
            body: "plain",
            formattedBody: "<strong>formatted</strong>",
            mentionedUserIds: ["@alice:example.com"],
        });
        expect(calls).toEqual(["raw"]);
    });

    it("builds one payload from mixed Markdown, Matrix extensions, and suppression zones", () => {
        const customEmoji = new Map<string, ComposerCustomEmoji>([
            ["tungstn", { shortcode: "tungstn", url: "mxc://example.com/tungstn", title: ":tungstn:" }],
        ]);

        expect(buildComposerMessagePayload(
            "hi @alice:example.com **bold** :tungstn: see https://example.com/path). `@alice:example.com https://hidden.example :tungstn:` ||@bob:example.com https://secret.example :tungstn:|| [docs](https://example.org)",
            members,
            customEmoji,
        )).toEqual({
            body: "hi Alice **bold** :tungstn: see https://example.com/path). `@alice:example.com https://hidden.example :tungstn:` ||@bob:example.com https://secret.example :tungstn:|| [docs](https://example.org)",
            formattedBody: "hi <a href=\"https://matrix.to/#/@alice:example.com\">Alice</a> <strong>bold</strong> <img data-mx-emoticon=\"true\" src=\"mxc://example.com/tungstn\" alt=\":tungstn:\" title=\":tungstn:\" height=\"32\"> see <a href=\"https://example.com/path\">https://example.com/path</a>). <code>@alice:example.com https://hidden.example :tungstn:</code> <span data-mx-spoiler>@bob:example.com https://secret.example :tungstn:</span> <a href=\"https://example.org\">docs</a>",
            mentionedUserIds: ["@alice:example.com"],
        });
    });

    it("renders standard Markdown strong text and links while preserving the raw plain body", () => {
        expect(buildComposerMessagePayload("read **this** at [the site](https://example.com)", [])).toEqual({
            body: "read **this** at [the site](https://example.com)",
            formattedBody: "read <strong>this</strong> at <a href=\"https://example.com\">the site</a>",
            mentionedUserIds: [],
        });
    });

    it("renders double-tilde Markdown as strikethrough", () => {
        expect(buildComposerMessagePayload("keep ~~this part~~ crossed out", [])).toEqual({
            body: "keep ~~this part~~ crossed out",
            formattedBody: "keep <del>this part</del> crossed out",
            mentionedUserIds: [],
        });
    });

    it("does not render single-tilde spans as strikethrough", () => {
        expect(buildComposerMessagePayload("keep ~this part~ plain", [])).toEqual({
            body: "keep ~this part~ plain",
            formattedBody: null,
            mentionedUserIds: [],
        });
    });

    it("lets Markdown-It own blockquote continuation rules", () => {
        expect(buildComposerMessagePayload("> quoted line\n> still quoted\n\nnormal", [])).toEqual({
            body: "> quoted line\n> still quoted\n\nnormal",
            formattedBody: "<blockquote>quoted line<br>still quoted</blockquote>normal",
            mentionedUserIds: [],
        });
    });

    it("renders Markdown lists without paragraph wrapper tags", () => {
        expect(buildComposerMessagePayload("- one\n- two", [])).toEqual({
            body: "- one\n- two",
            formattedBody: "<ul><li>one</li><li>two</li></ul>",
            mentionedUserIds: [],
        });
    });

    it("preserves spacing between a Markdown list and the next section label", () => {
        const body = "**Added**\n- One\n- Two\n\n**Changed / Fixed**\n- Three";

        expect(buildComposerMessagePayload(body, [])).toEqual({
            body,
            formattedBody: "<strong>Added</strong><ul><li>One</li><li>Two</li></ul><br><strong>Changed / Fixed</strong><ul><li>Three</li></ul>",
            mentionedUserIds: [],
        });
    });

    it("keeps Markdown block markers in plain body when replacing mentions", () => {
        expect(buildComposerMessagePayload("> @alice:example.com", members)).toEqual({
            body: "> Alice",
            formattedBody: "<blockquote><a href=\"https://matrix.to/#/@alice:example.com\">Alice</a></blockquote>",
            mentionedUserIds: ["@alice:example.com"],
        });
    });

    it("renders Matrix spoiler spans and preserves raw spoiler syntax in the plain body", () => {
        expect(buildComposerMessagePayload("keep ||secret <tag>||", [])).toEqual({
            body: "keep ||secret <tag>||",
            formattedBody: "keep <span data-mx-spoiler>secret &lt;tag&gt;</span>",
            mentionedUserIds: [],
        });
    });

    it("does not transform mentions, urls, or custom emoji inside spoilers", () => {
        const customEmoji = new Map<string, ComposerCustomEmoji>([
            ["tungstn", { shortcode: "tungstn", url: "mxc://example.com/tungstn", title: ":tungstn:" }],
        ]);

        expect(buildComposerMessagePayload(
            "||@alice:example.com https://example.com :tungstn:||",
            members,
            customEmoji,
        )).toEqual({
            body: "||@alice:example.com https://example.com :tungstn:||",
            formattedBody: "<span data-mx-spoiler>@alice:example.com https://example.com :tungstn:</span>",
            mentionedUserIds: [],
        });
    });
});
