// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import {
    buildYouTubeEmbedUrl,
    canonicalizeOEmbedCacheKey,
    extractFirstHttpUrl,
    extractFirstHttpUrlFromHtml,
    extractFirstSupportedOEmbedUrl,
    extractFirstSupportedOEmbedUrlFromFormattedHtml,
    extractFirstSupportedOEmbedUrlFromHtml,
    extractYouTubeVideoId,
    getClientEmbedProvider,
    isAllowedClientEmbedUrl,
    isSupportedOEmbedTargetUrl,
} from "./url-preview-utils";

describe("extractFirstHttpUrl", () => {
    it("returns null when no url is present", () => {
        expect(extractFirstHttpUrl("hello world")).toBeNull();
    });

    it("extracts the first http(s) url", () => {
        expect(
            extractFirstHttpUrl("check this https://example.com/video and also https://example.org"),
        ).toBe("https://example.com/video");
    });

    it("trims trailing punctuation", () => {
        expect(extractFirstHttpUrl("watch this: https://example.com/video).")).toBe("https://example.com/video");
    });

    it("extracts href from markdown links", () => {
        expect(
            extractFirstHttpUrl("watch [https://youtu.be/UMUG-XcBkes](https://youtu.be/UMUG-XcBkes)"),
        ).toBe("https://youtu.be/UMUG-XcBkes");
    });

    it("returns whichever URL appears earliest between bare URLs and markdown links", () => {
        expect(
            extractFirstHttpUrl("first https://example.com/first then [second](https://example.org/second)"),
        ).toBe("https://example.com/first");
        expect(
            extractFirstHttpUrl("first [md](https://example.com/md) then https://example.org/bare"),
        ).toBe("https://example.com/md");
    });

    it("skips fenced code blocks and inline code spans", () => {
        expect(
            extractFirstHttpUrl("```\nhttps://youtu.be/inCodeBlock\n```\n`https://youtu.be/inInlineCd1` real https://youtu.be/UMUG-XcBkes"),
        ).toBe("https://youtu.be/UMUG-XcBkes");
        expect(extractFirstHttpUrl("`https://youtu.be/UMUG-XcBkes`")).toBeNull();
    });

    it("trims trailing brackets from plain urls", () => {
        expect(extractFirstHttpUrl("watch this https://youtu.be/UMUG-XcBkes]")).toBe("https://youtu.be/UMUG-XcBkes");
    });
});

describe("extractFirstHttpUrlFromHtml and extractFirstSupportedOEmbedUrlFromHtml", () => {
    it("extracts links whose URL only exists in a formatted anchor", () => {
        expect(
            extractFirstHttpUrlFromHtml('<p>Watch <a href="https://youtu.be/UMUG-XcBkes?t=12&amp;list=abc">this</a></p>'),
        ).toBe("https://youtu.be/UMUG-XcBkes?t=12&list=abc");
    });

    it("ignores URLs in pre, code, spoilers (ancestor or descendant), invisible Unicode anchors, and matrix.to mentions", () => {
        expect(extractFirstHttpUrlFromHtml("<code>https://youtu.be/UMUG-XcBkes</code>")).toBeNull();
        expect(extractFirstHttpUrlFromHtml('<pre><a href="https://youtu.be/UMUG-XcBkes">code</a></pre>')).toBeNull();
        expect(extractFirstHttpUrlFromHtml('<code><a href="https://youtu.be/UMUG-XcBkes">code</a></code>')).toBeNull();
        expect(extractFirstHttpUrlFromHtml('<span data-mx-spoiler><a href="https://youtu.be/UMUG-XcBkes">spoiler</a></span>')).toBeNull();
        expect(extractFirstHttpUrlFromHtml('<a href="https://youtu.be/UMUG-XcBkes"><span data-mx-spoiler>hidden</span></a>')).toBeNull();
        expect(extractFirstHttpUrlFromHtml('<a href="https://youtu.be/UMUG-XcBkes">watch <span data-mx-spoiler>ending</span></a>')).toBeNull();
        expect(extractFirstHttpUrlFromHtml('<a href="https://youtu.be/UMUG-XcBkes"><code>https://youtu.be/UMUG-XcBkes</code></a>')).toBeNull();
        expect(extractFirstHttpUrlFromHtml('<mx-reply><blockquote><a href="https://youtu.be/UMUG-XcBkes">quoted</a></blockquote></mx-reply>')).toBeNull();
        expect(extractFirstHttpUrlFromHtml('<a href="https://youtu.be/UMUG-XcBkes"></a>')).toBeNull();
        expect(extractFirstHttpUrlFromHtml('<a href="https://youtu.be/UMUG-XcBkes">\u200B\uFEFF </a>')).toBeNull();
        expect(extractFirstHttpUrlFromHtml('<a href="https://youtu.be/UMUG-XcBkes">\u00AD</a>')).toBeNull();
        expect(extractFirstHttpUrlFromHtml('<a href="https://youtu.be/UMUG-XcBkes">\u2063\u202E</a>')).toBeNull();
        expect(extractFirstHttpUrlFromHtml('<a href="https://youtu.be/UMUG-XcBkes">\u2800\u3164</a>')).toBeNull();
        expect(extractFirstHttpUrlFromHtml('<a href="https://youtu.be/UMUG-XcBkes">\u{E0100}</a>')).toBeNull();
        expect(extractFirstHttpUrlFromHtml('<a href="https://youtu.be/UMUG-XcBkes">\u180B\u180C\u180D\u180F</a>')).toBeNull();
        expect(extractFirstHttpUrlFromHtml('<a href="https://youtu.be/UMUG-XcBkes">\u0301\u20DD</a>')).toBeNull();
        expect(extractFirstHttpUrlFromHtml('<a href="https://youtu.be/UMUG-XcBkes">\uE000</a>')).toBeNull();
        expect(extractFirstHttpUrlFromHtml('<a href="https://matrix.to/#/@alice:example.org">@alice</a>')).toBeNull();
        expect(extractFirstHttpUrlFromHtml('<a href="javascript:alert(1)">nope</a>')).toBeNull();
    });

    it("handles nested spoiler tags, quoted > in attributes, entity-encoded invisible fillers, and numeric href entities in non-DOM environments", () => {
        const originalDocument = globalThis.document;
        Object.defineProperty(globalThis, "document", { value: undefined, configurable: true });
        try {
            expect(
                extractFirstSupportedOEmbedUrlFromHtml(
                    '<span data-mx-spoiler><span>inner</span><a href="https://youtu.be/UMUG-XcBkes">secret</a></span>',
                ),
            ).toBeNull();
            expect(
                extractFirstSupportedOEmbedUrlFromHtml(
                    '<span data-mx-spoiler="a>b"><a href="https://youtu.be/UMUG-XcBkes">secret</a></span>',
                ),
            ).toBeNull();
            expect(
                extractFirstSupportedOEmbedUrlFromHtml(
                    '<a href="https://youtu.be/UMUG-XcBkes"><span data-mx-spoiler="x>y">hidden</span></a>',
                ),
            ).toBeNull();
            expect(
                extractFirstSupportedOEmbedUrlFromHtml(
                    '<a href="https://youtu.be/UMUG-XcBkes"><span data-mx-spoiler>hidden</span></a>',
                ),
            ).toBeNull();
            expect(
                extractFirstSupportedOEmbedUrlFromHtml(
                    '<a href="https://youtu.be/UMUG-XcBkes">watch <span data-mx-spoiler>ending</span></a>',
                ),
            ).toBeNull();
            expect(
                extractFirstSupportedOEmbedUrlFromHtml(
                    '<a href="https://youtu.be/UMUG-XcBkes"><code>https://youtu.be/UMUG-XcBkes</code></a>',
                ),
            ).toBeNull();
            expect(
                extractFirstSupportedOEmbedUrlFromHtml(
                    '<a href="https://youtu.be/UMUG-XcBkes">&#x200b;&#xE0100;&shy;&nbsp;</a>',
                ),
            ).toBeNull();
            // L-4: HTML5 invisible named entities are rejected in the non-DOM fallback.
            for (const invisibleEntityText of [
                "&Tab;&NewLine;",
                "&NonBreakingSpace;&MediumSpace;&VeryThinSpace;&ThinSpace;&ThickSpace;",
                "&InvisibleSeparator;&ApplyFunction;&af;&it;&ic;",
            ]) {
                expect(
                    extractFirstSupportedOEmbedUrlFromHtml(
                        `<a href="https://youtu.be/UMUG-XcBkes">${invisibleEntityText}</a>`,
                    ),
                    invisibleEntityText,
                ).toBeNull();
            }
            // L-4: quoted attribute values mentioning data-mx-spoiler or href= do not suppress or hijack valid anchors.
            expect(
                extractFirstSupportedOEmbedUrlFromHtml(
                    '<a title="data-mx-spoiler" href="https://youtu.be/UMUG-XcBkes">watch</a>',
                ),
            ).toBe("https://youtu.be/UMUG-XcBkes");
            expect(
                extractFirstSupportedOEmbedUrlFromHtml(
                    '<a href="https://youtu.be/UMUG-XcBkes"><span title="data-mx-spoiler">watch</span></a>',
                ),
            ).toBe("https://youtu.be/UMUG-XcBkes");
            expect(
                extractFirstSupportedOEmbedUrlFromHtml(
                    '<a title="href=\'https://evil.example/bad\'" href="https://youtu.be/UMUG-XcBkes">watch</a>',
                ),
            ).toBe("https://youtu.be/UMUG-XcBkes");
            // Positive coverage: legitimate non-Latin scripts and emoji anchor text remain extractable.
            for (const visibleLabel of [
                "日本語動画",
                "شاهد الفيديو",
                "צפה בסרטון",
                "Смотреть видео",
                "Café résumé",
                "🎵🔥",
            ]) {
                expect(
                    extractFirstSupportedOEmbedUrlFromHtml(
                        `<a href="https://youtu.be/UMUG-XcBkes">${visibleLabel}</a>`,
                    ),
                    `non-DOM ${visibleLabel}`,
                ).toBe("https://youtu.be/UMUG-XcBkes");
            }
            expect(
                extractFirstHttpUrlFromHtml(
                    '<a title="a>b" href="https://youtu.be/UMUG-XcBkes?t=12&#38;list=abc&#x26;x=1">watch</a>',
                ),
            ).toBe("https://youtu.be/UMUG-XcBkes?t=12&list=abc&x=1");
            expect(
                extractFirstSupportedOEmbedUrlFromFormattedHtml(
                    '<mx-reply><blockquote>https://youtu.be/UMUG-XcBkes</blockquote></mx-reply><span data-mx-spoiler="1>0">https://youtu.be/UMUG-XcBkes</span><p>Check https://vimeo.com/76979871</p>',
                ),
            ).toBe("https://vimeo.com/76979871");
        } finally {
            Object.defineProperty(globalThis, "document", { value: originalDocument, configurable: true });
        }

        // Positive DOM coverage for legitimate non-Latin scripts and emoji anchor text.
        for (const visibleLabel of [
            "日本語動画",
            "شاهد الفيديو",
            "צפה בסרטון",
            "Смотреть видео",
            "Café résumé",
            "🎵🔥",
        ]) {
            expect(
                extractFirstSupportedOEmbedUrlFromHtml(
                    `<a href="https://youtu.be/UMUG-XcBkes">${visibleLabel}</a>`,
                ),
                `DOM ${visibleLabel}`,
            ).toBe("https://youtu.be/UMUG-XcBkes");
        }
    });

    it("extracts supported OEmbed URLs from plain text while skipping unsupported links and code", () => {
        expect(
            extractFirstSupportedOEmbedUrl("read https://example.org and `https://youtu.be/code1234567` then https://vimeo.com/76979871"),
        ).toBe("https://vimeo.com/76979871");
        expect(extractFirstSupportedOEmbedUrl("read https://example.org/docs")).toBeNull();
    });

    it("skips unsupported links and matrix.to mentions to find the first supported OEmbed URL", () => {
        const html = [
            '<a href="https://matrix.to/#/@alice:example.org">Alice</a>',
            '<a href="https://example.org/docs">docs</a>',
            '<span data-mx-spoiler><a href="https://youtu.be/spoiler1234">hidden</a></span>',
            '<a href="https://vimeo.com/76979871/abcdef12">watch this</a>',
        ].join(" ");
        expect(extractFirstSupportedOEmbedUrlFromHtml(html)).toBe("https://vimeo.com/76979871/abcdef12");
        expect(extractFirstSupportedOEmbedUrlFromHtml('<a href="https://example.org/docs">docs</a>')).toBeNull();
    });
});

describe("isSupportedOEmbedTargetUrl", () => {
    it("accepts all 6 supported providers and rejects unsupported or malformed URLs", () => {
        for (const valid of [
            "https://youtu.be/marQriyYulo?t=740",
            "https://music.youtube.com/watch?v=marQriyYulo",
            "https://www.youtube-nocookie.com/embed/marQriyYulo",
            "https://vimeo.com/76979871",
            "https://vimeo.com/76979871/abcdef12",
            "https://vimeo.com/channels/staffpicks/76979871",
            "https://vimeo.com/groups/shortfilms/videos/76979871",
            "https://vimeo.com/album/42/video/76979871",
            "https://player.vimeo.com/video/76979871?h=abcdef12",
            "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
            "https://open.spotify.com/intl-de/album/4cOdK2wGLETKBW3PvgPWqT",
            "https://open.spotify.com/intl-pt-br/episode/4cOdK2wGLETKBW3PvgPWqT",
            "https://soundcloud.com/artist/track-name",
            "https://m.soundcloud.com/artist/sets/playlist?secret_token=s-abc123",
            "https://x.com/alice/status/1234567890",
            "https://mobile.twitter.com/i/web/status/1234567890",
            "https://www.tiktok.com/@creator.name/video/7123456789012345678",
        ]) {
            expect(isSupportedOEmbedTargetUrl(valid), valid).toBe(true);
        }

        for (const invalid of [
            "http://youtu.be/marQriyYulo",
            "https://youtu.be./marQriyYulo",
            "https://youtu.be:444/marQriyYulo",
            "https://user@youtu.be/marQriyYulo",
            "https://example.org/watch?v=marQriyYulo",
            "https://soundcloud.com/discover/sets",
            "https://soundcloud.com/login/next",
            "https://soundcloud.com/artist/track?secret_token=invalid",
            "https://soundcloud.com/artist/track?secret_token=s-One&secret_token=s-Two",
            "https://soundcloud.com/artist/track/s-Path1?secret_token=s-Query2",
            "https://open.spotify.com/user/alice",
            "https://vimeo.com/012345",
            "https://vimeo.com/76979871/aaaa?h=bbbb",
            "https://www.tiktok.com/creator/video/7123456789012345678",
        ]) {
            expect(isSupportedOEmbedTargetUrl(invalid), invalid).toBe(false);
        }
    });

    it("canonicalizes cache keys identically across query/fragment/host variants for all 6 providers", () => {
        expect(canonicalizeOEmbedCacheKey("https://youtu.be/marQriyYulo?t=1m30s&si=abc#frag")).toBe(
            "https://www.youtube.com/watch?v=marQriyYulo&start=90",
        );
        expect(canonicalizeOEmbedCacheKey("https://www.youtube.com/watch?v=marQriyYulo&utm_source=x#section")).toBe(
            "https://www.youtube.com/watch?v=marQriyYulo",
        );
        expect(canonicalizeOEmbedCacheKey("https://vimeo.com/76979871/AbCdEf?utm=1")).toBe(
            "https://vimeo.com/76979871/abcdef",
        );
        expect(canonicalizeOEmbedCacheKey("https://player.vimeo.com/video/76979871?h=abcdef")).toBe(
            "https://vimeo.com/76979871/abcdef",
        );
        expect(canonicalizeOEmbedCacheKey("https://open.spotify.com/intl-fr/track/4cOdK2wGLETKBW3PvgPWqT?si=1")).toBe(
            "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
        );
        expect(canonicalizeOEmbedCacheKey("https://soundcloud.com/dj/sets/s-summer-mix?utm=1")).toBe(
            "https://soundcloud.com/dj/sets/s-summer-mix",
        );
        expect(canonicalizeOEmbedCacheKey("https://soundcloud.com/dj/track/s-Same?secret_token=s-Same&utm=1")).toBe(
            "https://soundcloud.com/dj/track/s-Same",
        );
        expect(canonicalizeOEmbedCacheKey("https://m.soundcloud.com/dj/track?secret_token=s-OnlyQuery&utm=1")).toBe(
            "https://soundcloud.com/dj/track?secret_token=s-OnlyQuery",
        );
        expect(canonicalizeOEmbedCacheKey("https://mobile.twitter.com/i/web/status/1234567890?s=20")).toBe(
            "https://x.com/i/status/1234567890",
        );
        expect(canonicalizeOEmbedCacheKey("https://tiktok.com/@creator.name/video/7123456789012345678?foo=1")).toBe(
            "https://www.tiktok.com/@creator.name/video/7123456789012345678",
        );
        expect(canonicalizeOEmbedCacheKey("https://example.org/watch?v=marQriyYulo")).toBeNull();
    });
});

describe("isAllowedClientEmbedUrl and getClientEmbedProvider", () => {
    it("matches Electron and Rust Tier 1 YouTube, Vimeo, Spotify, and SoundCloud rules strictly", () => {
        expect(getClientEmbedProvider("https://www.youtube-nocookie.com/embed/marQriyYulo?autoplay=1&rel=0&modestbranding=1&start=42")).toBe("youtube");
        expect(getClientEmbedProvider("https://player.vimeo.com/video/76979871?h=abcdef12&autoplay=1&dnt=1")).toBe("vimeo");
        expect(isAllowedClientEmbedUrl("https://player.vimeo.com/video/76979871?autoplay=1&dnt=1")).toBe(true);
        expect(getClientEmbedProvider("https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT")).toBe("spotify");
        expect(
            getClientEmbedProvider(
                "https://w.soundcloud.com/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293%3Fsecret_token%3Ds-AbCd123&auto_play=true&visual=true",
            ),
        ).toBe("soundcloud");

        for (const invalid of [
            "https://www.youtube.com/embed/marQriyYulo?autoplay=1",
            "https://www.youtube-nocookie.com:443/embed/marQriyYulo",
            "https://www.youtube-nocookie.com./embed/marQriyYulo",
            "https://player.vimeo.com/video/76979871?autoplay=1",
            "https://player.vimeo.com/video/76979871?dnt=0",
            "https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT?utm_source=oembed",
            "https://open.spotify.com/embed/user/alice",
            "https://w.soundcloud.com/player?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F1",
            "https://w.soundcloud.com/player/?url=https%3A%2F%2Fevil.example%2Ftracks%2F1",
            "https://w.soundcloud.com/player/?url=http%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F1",
            "https://www.tiktok.com/embed/v2/7123456789012345678",
        ]) {
            expect(isAllowedClientEmbedUrl(invalid), invalid).toBe(false);
            expect(getClientEmbedProvider(invalid), invalid).toBeNull();
        }
    });
});

describe("extractYouTubeVideoId", () => {
    it("extracts ids from supported YouTube URL shapes", () => {
        expect(extractYouTubeVideoId("https://youtu.be/marQriyYulo?t=740")).toBe("marQriyYulo");
        expect(extractYouTubeVideoId("https://www.youtube.com/watch?v=marQriyYulo&t=740")).toBe("marQriyYulo");
        expect(extractYouTubeVideoId("https://www.youtube.com/embed/marQriyYulo?start=740")).toBe("marQriyYulo");
        expect(extractYouTubeVideoId("https://www.youtube.com/shorts/marQriyYulo")).toBe("marQriyYulo");
        expect(extractYouTubeVideoId("https://www.youtube-nocookie.com/embed/marQriyYulo")).toBe("marQriyYulo");
    });

    it("rejects non-YouTube, non-https, port, trailing-dot, and malformed video ids", () => {
        expect(extractYouTubeVideoId("https://example.com/watch?v=marQriyYulo")).toBeNull();
        expect(extractYouTubeVideoId("https://youtu.be/not-valid")).toBeNull();
        expect(extractYouTubeVideoId("http://youtu.be/marQriyYulo")).toBeNull();
        expect(extractYouTubeVideoId("https://evil.youtube.com/watch?v=marQriyYulo")).toBeNull();
        expect(extractYouTubeVideoId("https://www.youtube.com./watch?v=marQriyYulo")).toBeNull();
    });
});

describe("buildYouTubeEmbedUrl", () => {
    it("builds privacy-hosted embed urls for normal YouTube links", () => {
        expect(buildYouTubeEmbedUrl("https://youtu.be/marQriyYulo")).toBe(
            "https://www.youtube-nocookie.com/embed/marQriyYulo?autoplay=1&rel=0&modestbranding=1",
        );
    });

    it("preserves numeric timestamp params as the embed start param", () => {
        expect(buildYouTubeEmbedUrl("https://youtu.be/marQriyYulo?t=740")).toBe(
            "https://www.youtube-nocookie.com/embed/marQriyYulo?autoplay=1&rel=0&modestbranding=1&start=740",
        );
    });

    it("supports common YouTube timestamp formats", () => {
        expect(buildYouTubeEmbedUrl("https://www.youtube.com/watch?v=marQriyYulo&t=12m20s")).toContain("&start=740");
        expect(buildYouTubeEmbedUrl("https://www.youtube.com/watch?v=marQriyYulo#t=1:02:03")).toContain("&start=3723");
        expect(buildYouTubeEmbedUrl("https://www.youtube.com/embed/marQriyYulo?start=90")).toContain("&start=90");
    });

    it("ignores invalid, zero, oversized-token, or out-of-range timestamps", () => {
        expect(buildYouTubeEmbedUrl("https://youtu.be/marQriyYulo?t=0")).toBe(
            "https://www.youtube-nocookie.com/embed/marQriyYulo?autoplay=1&rel=0&modestbranding=1",
        );
        expect(buildYouTubeEmbedUrl("https://youtu.be/marQriyYulo?t=nope")).toBe(
            "https://www.youtube-nocookie.com/embed/marQriyYulo?autoplay=1&rel=0&modestbranding=1",
        );
        expect(buildYouTubeEmbedUrl("https://youtu.be/marQriyYulo?t=9999999")).toBe(
            "https://www.youtube-nocookie.com/embed/marQriyYulo?autoplay=1&rel=0&modestbranding=1&start=9999999",
        );
        for (const outOfRangeUrl of [
            "https://youtu.be/marQriyYulo?t=10000000",
            "https://www.youtube.com/watch?v=marQriyYulo&start=999999999",
            "https://www.youtube.com/watch?v=marQriyYulo&t=3000h",
            "https://www.youtube.com/watch?v=marQriyYulo#t=3000:00:00",
            `https://youtu.be/marQriyYulo?t=${"1".repeat(33)}`,
        ]) {
            expect(buildYouTubeEmbedUrl(outOfRangeUrl), outOfRangeUrl).toBe(
                "https://www.youtube-nocookie.com/embed/marQriyYulo?autoplay=1&rel=0&modestbranding=1",
            );
        }
    });
});
