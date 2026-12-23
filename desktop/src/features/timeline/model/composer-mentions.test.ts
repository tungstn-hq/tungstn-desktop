import { describe, expect, it } from "vitest";
import { buildComposerMessagePayload, buildSendSafeCustomEmojiMap, type ComposerCustomEmoji } from "./composer-mentions";

describe("buildComposerMessagePayload", () => {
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

    it("builds matrix mention anchors for known mxids in the composer body", () => {
        expect(buildComposerMessagePayload("hi @alice:example.com and @bob:example.com", members)).toEqual({
            body: "hi Alice and Bob",
            formattedBody: "hi <a href=\"https://matrix.to/#/@alice:example.com\">Alice</a> and <a href=\"https://matrix.to/#/@bob:example.com\">Bob</a>",
            mentionedUserIds: ["@alice:example.com", "@bob:example.com"],
        });
    });

    it("ignores lookalikes that are not bounded as standalone mentions", () => {
        expect(buildComposerMessagePayload("prefix@alice:example.com suffix", members)).toEqual({
            body: "prefix@alice:example.com suffix",
            formattedBody: null,
            mentionedUserIds: [],
        });
    });

    it("keeps duplicate mentions but de-duplicates the mentions payload", () => {
        expect(buildComposerMessagePayload("@alice:example.com, meet @alice:example.com", members)).toEqual({
            body: "Alice, meet Alice",
            formattedBody: "<a href=\"https://matrix.to/#/@alice:example.com\">Alice</a>, meet <a href=\"https://matrix.to/#/@alice:example.com\">Alice</a>",
            mentionedUserIds: ["@alice:example.com"],
        });
    });

    it("preserves line breaks when formatted html is emitted", () => {
        expect(buildComposerMessagePayload("hi\n@alice:example.com", members)).toEqual({
            body: "hi\nAlice",
            formattedBody: "hi<br><a href=\"https://matrix.to/#/@alice:example.com\">Alice</a>",
            mentionedUserIds: ["@alice:example.com"],
        });
    });

    it("renders backticked spans as inline code without treating surrounding text as markdown", () => {
        expect(buildComposerMessagePayload("plain <tag> `<test>` then `MARKDOWN HUEHUEH`", members)).toEqual({
            body: "plain <tag> `<test>` then `MARKDOWN HUEHUEH`",
            formattedBody: "plain &lt;tag&gt; <code>&lt;test&gt;</code> then <code>MARKDOWN HUEHUEH</code>",
            mentionedUserIds: [],
        });
    });

    it("renders underscore-delimited spans as italic markdown", () => {
        expect(buildComposerMessagePayload("typing _something like this_ works", members)).toEqual({
            body: "typing _something like this_ works",
            formattedBody: "typing <em>something like this</em> works",
            mentionedUserIds: [],
        });
    });

    it("does not render word underscores as italic markdown", () => {
        expect(buildComposerMessagePayload("keep snake_case_name plain", members)).toEqual({
            body: "keep snake_case_name plain",
            formattedBody: null,
            mentionedUserIds: [],
        });
    });

    it("renders fenced code blocks with optional language classes", () => {
        expect(buildComposerMessagePayload("```md\n# Title\n\nbody\n```", members)).toEqual({
            body: "```md\n# Title\n\nbody\n```",
            formattedBody: "<pre><code class=\"language-md\"># Title\n\nbody</code></pre>",
            mentionedUserIds: [],
        });
    });

    it("does not transform markdown, mentions, links, or custom emoji inside fenced code blocks", () => {
        const customEmoji = new Map<string, ComposerCustomEmoji>([
            ["tungstn", { shortcode: "tungstn", url: "mxc://example.com/tungstn", title: ":tungstn:" }],
        ]);

        expect(buildComposerMessagePayload(
            "```md\n_hi_ @alice:example.com https://example.com :tungstn:\n```",
            members,
            customEmoji,
        )).toEqual({
            body: "```md\n_hi_ @alice:example.com https://example.com :tungstn:\n```",
            formattedBody: "<pre><code class=\"language-md\">_hi_ @alice:example.com https://example.com :tungstn:</code></pre>",
            mentionedUserIds: [],
        });
    });

    it("adds formatted anchors for urls while keeping plain text fallback readable", () => {
        expect(buildComposerMessagePayload("watch https://example.com/video", members)).toEqual({
            body: "watch https://example.com/video",
            mentionedUserIds: [],
            formattedBody: "watch <a href=\"https://example.com/video\">https://example.com/video</a>",
        });
    });

    it("keeps url punctuation outside markdown links", () => {
        expect(buildComposerMessagePayload("watch https://example.com/video).", members)).toEqual({
            body: "watch https://example.com/video).",
            mentionedUserIds: [],
            formattedBody: "watch <a href=\"https://example.com/video\">https://example.com/video</a>).",
        });
    });

    it("supports mentions and links in the same message", () => {
        expect(buildComposerMessagePayload("hi @alice:example.com see https://example.com", members)).toEqual({
            body: "hi Alice see https://example.com",
            formattedBody: "hi <a href=\"https://matrix.to/#/@alice:example.com\">Alice</a> see <a href=\"https://example.com/\">https://example.com/</a>",
            mentionedUserIds: ["@alice:example.com"],
        });
    });

    it("sends account custom emoji as Matrix custom HTML", () => {
        const customEmoji = new Map<string, ComposerCustomEmoji>([
            ["tungstn", { shortcode: "tungstn", url: "mxc://example.com/account-emoji", title: ":tungstn:" }],
        ]);

        expect(buildComposerMessagePayload("hello :tungstn:", members, customEmoji)).toEqual({
            body: "hello :tungstn:",
            formattedBody: "hello <img data-mx-emoticon=\"true\" src=\"mxc://example.com/account-emoji\" alt=\":tungstn:\" title=\":tungstn:\" height=\"32\">",
            mentionedUserIds: [],
        });
    });

    it("sends room custom emoji as Matrix custom HTML", () => {
        const customEmoji = new Map<string, ComposerCustomEmoji>([
            ["gliz", { shortcode: "gliz", url: "mxc://example.com/room-emoji", title: ":gliz:" }],
        ]);

        expect(buildComposerMessagePayload(":gliz:", members, customEmoji).formattedBody).toBe(
            "<img data-mx-emoticon=\"true\" src=\"mxc://example.com/room-emoji\" alt=\":gliz:\" title=\":gliz:\" height=\"32\">",
        );
    });

    it("leaves unknown custom emoji shortcodes as plain text", () => {
        const customEmoji = new Map<string, ComposerCustomEmoji>([
            ["known", { shortcode: "known", url: "mxc://example.com/known", title: ":known:" }],
        ]);

        expect(buildComposerMessagePayload("hello :unknown:", members, customEmoji)).toEqual({
            body: "hello :unknown:",
            formattedBody: null,
            mentionedUserIds: [],
        });
    });

    it("uses the portable original image url instead of repaired or local-only urls", () => {
        const customEmoji = buildSendSafeCustomEmojiMap([
            {
                emoticon: {
                    shortcode: "blobcat",
                    url: "mxc://example.com/static-repair",
                    image: {
                        url: "mxc://example.com/animated-original",
                    },
                    local_url: "file:///tmp/blobcat.webp",
                    repair_url: "https://repair.example/blobcat.webp",
                    display_name: null,
                    body: null,
                },
            },
        ]);

        expect(customEmoji.get("blobcat")?.url).toBe("mxc://example.com/animated-original");
        expect(buildComposerMessagePayload(":blobcat:", members, customEmoji).formattedBody).toContain(
            "src=\"mxc://example.com/animated-original\"",
        );
    });

    it("excludes custom emoji without portable mxc urls", () => {
        const customEmoji = buildSendSafeCustomEmojiMap([
            {
                emoticon: {
                    shortcode: "local",
                    url: "file:///tmp/local.webp",
                    display_name: null,
                    body: null,
                },
            },
        ]);

        expect(customEmoji.has("local")).toBe(false);
        expect(buildComposerMessagePayload(":local:", members, customEmoji).formattedBody).toBeNull();
    });

    it("escapes text and custom emoji attributes", () => {
        const customEmoji = new Map<string, ComposerCustomEmoji>([
            ["evil", { shortcode: "evil", url: "mxc://example.com/evil", title: "\"bad\"&<" }],
        ]);

        expect(buildComposerMessagePayload("hi <tag> :evil:", members, customEmoji).formattedBody).toBe(
            "hi &lt;tag&gt; <img data-mx-emoticon=\"true\" src=\"mxc://example.com/evil\" alt=\"&quot;bad&quot;&amp;&lt;\" title=\"&quot;bad&quot;&amp;&lt;\" height=\"32\">",
        );
    });

    it("preserves newlines as html line breaks in custom emoji formatted bodies", () => {
        const customEmoji = new Map<string, ComposerCustomEmoji>([
            ["tungstn", { shortcode: "tungstn", url: "mxc://example.com/tungstn", title: ":tungstn:" }],
        ]);

        expect(buildComposerMessagePayload("hello\n:tungstn:", members, customEmoji).formattedBody).toBe(
            "hello<br><img data-mx-emoticon=\"true\" src=\"mxc://example.com/tungstn\" alt=\":tungstn:\" title=\":tungstn:\" height=\"32\">",
        );
    });

    it("combines escaped angle text, inline code, and custom emoji", () => {
        const customEmoji = new Map<string, ComposerCustomEmoji>([
            ["tungstn", { shortcode: "tungstn", url: "mxc://example.com/tungstn", title: ":tungstn:" }],
        ]);

        expect(buildComposerMessagePayload(
            "hoi wat is dit <test test test> `<test>` testje emoji :tungstn: stom stom `MARKDOWN HUEHUEH`",
            members,
            customEmoji,
        )).toEqual({
            body: "hoi wat is dit <test test test> `<test>` testje emoji :tungstn: stom stom `MARKDOWN HUEHUEH`",
            formattedBody: "hoi wat is dit &lt;test test test&gt; <code>&lt;test&gt;</code> testje emoji <img data-mx-emoticon=\"true\" src=\"mxc://example.com/tungstn\" alt=\":tungstn:\" title=\":tungstn:\" height=\"32\"> stom stom <code>MARKDOWN HUEHUEH</code>",
            mentionedUserIds: [],
        });
    });

    it("does not transform mentions, links, or custom emoji inside backticked spans", () => {
        const customEmoji = new Map<string, ComposerCustomEmoji>([
            ["tungstn", { shortcode: "tungstn", url: "mxc://example.com/tungstn", title: ":tungstn:" }],
        ]);

        expect(buildComposerMessagePayload(
            "`@alice:example.com https://example.com :tungstn:`",
            members,
            customEmoji,
        )).toEqual({
            body: "`@alice:example.com https://example.com :tungstn:`",
            formattedBody: "<code>@alice:example.com https://example.com :tungstn:</code>",
            mentionedUserIds: [],
        });
    });

    it("combines mentions, links, and custom emoji in formatted bodies", () => {
        const customEmoji = new Map<string, ComposerCustomEmoji>([
            ["tungstn", { shortcode: "tungstn", url: "mxc://example.com/tungstn", title: ":tungstn:" }],
        ]);

        expect(buildComposerMessagePayload(
            "hi @alice:example.com :tungstn: see https://example.com",
            members,
            customEmoji,
        )).toEqual({
            body: "hi Alice :tungstn: see https://example.com",
            formattedBody: "hi <a href=\"https://matrix.to/#/@alice:example.com\">Alice</a> <img data-mx-emoticon=\"true\" src=\"mxc://example.com/tungstn\" alt=\":tungstn:\" title=\":tungstn:\" height=\"32\"> see <a href=\"https://example.com/\">https://example.com/</a>",
            mentionedUserIds: ["@alice:example.com"],
        });
    });
});
