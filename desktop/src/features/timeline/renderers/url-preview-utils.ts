const MAX_CLEAN_URL_LENGTH = 2048;
const MAX_EMBED_QUERY_LENGTH = 256;
const MAX_SOUNDCLOUD_EMBED_QUERY_LENGTH = 384;
const MAX_TIMESTAMP_TOKEN_LENGTH = 32;
const MAX_YOUTUBE_START_SECONDS = 9_999_999;

const DISALLOWED_CLEAN_URL_CHARS_RE = /[\u0000-\u0020\u007f-\u009f\\]|\s/;
const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```/g;
const INLINE_CODE_SPAN_RE = /`[^`\n]*`/g;
const HTTP_URL_RE = /\bhttps?:\/\/[^\s<>()]+/gi;
const MARKDOWN_LINK_RE = /\[[^\]]+\]\((https?:\/\/[^)\s]+)\)/gi;
const HTML_TAG_SCAN_RE = /<(\/?)([a-z][a-z0-9-]*)(?=\s|\/|>)((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
const HTML_TAG_STRIP_RE = /<(?:"[^"]*"|'[^']*'|[^>"'])*>/g;
const SPOILER_REMOVED_SENTINEL = "\u0000TUNGSTN_SPOILER\u0000";
const IGNORED_HTML_CONTAINER_TAGS = new Set(["mx-reply", "pre", "code"]);
const HTML_ANCHOR_RE = /<a\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/a>/gi;
const HTML_ENTITY_RE = /&(?:#([0-9]{1,7})|#x([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));/g;
const NAMED_HTML_ENTITIES: ReadonlyMap<string, string> = new Map([
    ["amp", "&"],
    ["lt", "<"],
    ["gt", ">"],
    ["quot", '"'],
    ["apos", "'"],
    ["tab", "\t"],
    ["newline", "\n"],
    ["nbsp", "\u00A0"],
    ["nonbreakingspace", "\u00A0"],
    ["shy", "\u00AD"],
    ["zwsp", "\u200B"],
    ["zwnj", "\u200C"],
    ["zwj", "\u200D"],
    ["lrm", "\u200E"],
    ["rlm", "\u200F"],
    ["ensp", "\u2002"],
    ["emsp", "\u2003"],
    ["thinsp", "\u2009"],
    ["thinspace", "\u2009"],
    ["hairsp", "\u200A"],
    ["verythinspace", "\u200A"],
    ["mediumspace", "\u205F"],
    ["thickspace", "\u205F\u200A"],
    ["zerowidthspace", "\u200B"],
    ["negativeverythinspace", "\u200B"],
    ["negativethinspace", "\u200B"],
    ["negativemediumspace", "\u200B"],
    ["negativethickspace", "\u200B"],
    ["nobreak", "\u2060"],
    ["applyfunction", "\u2061"],
    ["af", "\u2061"],
    ["invisibletimes", "\u2062"],
    ["it", "\u2062"],
    ["invisiblecomma", "\u2063"],
    ["invisibleseparator", "\u2063"],
    ["ic", "\u2063"],
]);
const INVISIBLE_ANCHOR_CHARS_RE = /[\s\p{Cf}\p{Cc}\p{Mn}\p{Me}\p{Cn}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFFA0\uFE00-\uFE0F\u{E0100}-\u{E01EF}]+/gu;
const VISIBLE_ANCHOR_CHAR_RE = /[\p{L}\p{N}\p{P}\p{S}]/u;

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_EMBED_PATH_RE = /^\/embed\/[A-Za-z0-9_-]{11}$/;
const YOUTUBE_START_PARAM_RE = /^[1-9]\d{0,6}$/;
const ALLOWED_YOUTUBE_EMBED_QUERY_KEYS = new Set(["autoplay", "rel", "modestbranding", "start"]);

const VIMEO_ID_RE = /^[1-9]\d{0,15}$/;
const VIMEO_EMBED_PATH_RE = /^\/video\/[1-9]\d{0,15}$/;
const VIMEO_HASH_RE = /^[a-fA-F0-9]{1,32}$/;
const ALLOWED_VIMEO_EMBED_QUERY_KEYS = new Set(["h", "autoplay", "dnt"]);

const SPOTIFY_INTL_RE = /^intl-[a-z]{2}(?:-[a-z]{2})?$/;
const SPOTIFY_KINDS = new Set(["track", "album", "playlist", "episode", "show", "artist"]);
const SPOTIFY_ID_RE = /^[A-Za-z0-9]{1,64}$/;
const SPOTIFY_EMBED_PATH_RE = /^\/embed\/(track|album|playlist|episode|show|artist)\/[A-Za-z0-9]{1,64}$/;

const SOUNDCLOUD_API_PATH_RE = /^\/(tracks|playlists)\/[1-9]\d{0,15}$/;
const SOUNDCLOUD_SECRET_TOKEN_RE = /^s-[A-Za-z0-9_-]{1,64}$/;
const ALLOWED_SOUNDCLOUD_EMBED_QUERY_KEYS = new Set([
    "url",
    "auto_play",
    "visual",
    "hide_related",
    "show_comments",
    "show_user",
    "show_reposts",
    "show_teaser",
    "show_artwork",
]);

const SAFE_SLUG_RE = /^[A-Za-z0-9._-]+$/;
const STATUS_ID_RE = /^[1-9]\d{0,23}$/;
const X_USERNAME_RE = /^[A-Za-z0-9_]{1,64}$/;

const YOUTUBE_WATCH_HOSTS = new Set([
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
]);
const YOUTUBE_NOCOOKIE_HOSTS = new Set(["youtube-nocookie.com", "www.youtube-nocookie.com"]);
const VIMEO_HOSTS = new Set(["vimeo.com", "www.vimeo.com"]);
const SOUNDCLOUD_HOSTS = new Set(["soundcloud.com", "www.soundcloud.com", "m.soundcloud.com"]);
const SOUNDCLOUD_UTILITY_ROUTES = new Set([
    "discover",
    "stream",
    "library",
    "you",
    "upload",
    "settings",
    "signin",
    "login",
    "logout",
    "signup",
    "search",
    "charts",
    "pages",
    "terms-of-use",
    "mobile",
    "notifications",
    "messages",
    "pro",
    "go",
    "stations",
    "people",
]);
const X_HOSTS = new Set([
    "twitter.com",
    "www.twitter.com",
    "mobile.twitter.com",
    "x.com",
    "www.x.com",
    "mobile.x.com",
]);
const TIKTOK_HOSTS = new Set(["tiktok.com", "www.tiktok.com"]);

export type ClientEmbedProvider = "youtube" | "vimeo" | "spotify" | "soundcloud";

function trimTrailingPunctuation(value: string): string {
    return value.replace(/[\])},.;!?]+$/g, "");
}

function normalizeHttpUrl(value: string): string | null {
    try {
        const parsed = new URL(value);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
        return parsed.toString();
    } catch {
        return null;
    }
}

function parseCleanHttpsUrl(rawUrl: string): URL | null {
    if (
        typeof rawUrl !== "string"
        || rawUrl.length === 0
        || rawUrl.length > MAX_CLEAN_URL_LENGTH
        || DISALLOWED_CLEAN_URL_CHARS_RE.test(rawUrl)
    ) {
        return null;
    }

    if (rawUrl.slice(0, 8).toLowerCase() !== "https://") {
        return null;
    }

    const afterScheme = rawUrl.slice(8);
    const authorityEnd = afterScheme.search(/[/?#]/);
    const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
    if (
        authority.length === 0
        || authority.includes("@")
        || authority.includes(":")
        || authority.startsWith(".")
        || authority.endsWith(".")
        || authority.includes("..")
    ) {
        return null;
    }

    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return null;
    }

    if (
        parsed.protocol !== "https:"
        || parsed.username !== ""
        || parsed.password !== ""
        || parsed.port !== ""
        || parsed.hostname.endsWith(".")
    ) {
        return null;
    }

    return parsed;
}

function cleanPathSegments(parsed: URL): string[] | null {
    const rawPath = parsed.pathname;
    if (!rawPath.startsWith("/")) return null;
    const withoutLeading = rawPath.slice(1);
    const trimmed = withoutLeading.endsWith("/")
        ? withoutLeading.slice(0, -1)
        : withoutLeading;
    if (trimmed.length === 0) return [];
    const segments = trimmed.split("/");
    if (segments.some((segment) => segment.length === 0)) return null;
    return segments;
}

function isMatrixToHost(rawUrl: string): boolean {
    try {
        const host = new URL(rawUrl).hostname.toLowerCase();
        return host === "matrix.to" || host === "www.matrix.to";
    } catch {
        return false;
    }
}

function decodeHtmlEntities(input: string): string {
    if (!input.includes("&")) return input;
    return input.replace(HTML_ENTITY_RE, (full, dec?: string, hex?: string, named?: string) => {
        if (dec !== undefined) {
            const codePoint = Number.parseInt(dec, 10);
            if (!Number.isSafeInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
                return full;
            }
            if (codePoint === 0 || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
                return "\uFFFD";
            }
            return String.fromCodePoint(codePoint);
        }
        if (hex !== undefined) {
            const codePoint = Number.parseInt(hex, 16);
            if (!Number.isSafeInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
                return full;
            }
            if (codePoint === 0 || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
                return "\uFFFD";
            }
            return String.fromCodePoint(codePoint);
        }
        if (named !== undefined) {
            return NAMED_HTML_ENTITIES.get(named.toLowerCase()) ?? full;
        }
        return full;
    });
}

function isAsciiWhitespace(char: string): boolean {
    return char === " " || char === "\t" || char === "\n" || char === "\r" || char === "\f";
}

function isSelfClosingAttrs(attrs: string): boolean {
    const trimmed = attrs.trimEnd();
    return trimmed.endsWith("/") && !/=\s*[^\s"']*\/$/.test(trimmed);
}

function parseHtmlTagAttributes(rawAttrs: string): Map<string, string> {
    const attrs = new Map<string, string>();
    const input = isSelfClosingAttrs(rawAttrs) ? rawAttrs.trimEnd().slice(0, -1) : rawAttrs;
    let i = 0;
    const len = input.length;

    while (i < len) {
        while (i < len && (isAsciiWhitespace(input[i]!) || input[i] === "/")) {
            i += 1;
        }
        if (i >= len) break;

        const nameStart = i;
        while (
            i < len
            && !isAsciiWhitespace(input[i]!)
            && input[i] !== "="
            && input[i] !== "/"
            && input[i] !== ">"
        ) {
            i += 1;
        }
        const name = input.slice(nameStart, i).toLowerCase();
        if (!name) {
            i += 1;
            continue;
        }

        while (i < len && isAsciiWhitespace(input[i]!)) {
            i += 1;
        }

        let value = "";
        if (i < len && input[i] === "=") {
            i += 1;
            while (i < len && isAsciiWhitespace(input[i]!)) {
                i += 1;
            }
            if (i < len && (input[i] === '"' || input[i] === "'")) {
                const quote = input[i]!;
                i += 1;
                const valStart = i;
                while (i < len && input[i] !== quote) {
                    i += 1;
                }
                value = input.slice(valStart, i);
                if (i < len && input[i] === quote) {
                    i += 1;
                }
            } else {
                const valStart = i;
                while (i < len && !isAsciiWhitespace(input[i]!) && input[i] !== ">") {
                    i += 1;
                }
                value = input.slice(valStart, i);
            }
        }

        if (!attrs.has(name)) {
            attrs.set(name, value);
        }
    }

    return attrs;
}

function hasVisibleAnchorText(text: string | null | undefined): boolean {
    if (!text) return false;
    const visible = text.replace(INVISIBLE_ANCHOR_CHARS_RE, "");
    return visible.length > 0 && VISIBLE_ANCHOR_CHAR_RE.test(visible);
}

function stripCodeFromPlainText(input: string): string {
    return input
        .replace(FENCED_CODE_BLOCK_RE, " ")
        .replace(INLINE_CODE_SPAN_RE, " ");
}

function stripIgnoredHtmlRegions(input: string, extraIgnoredTags?: ReadonlySet<string>): string {
    const normalizedInput = input.includes("\u0000") ? input.replace(/\u0000/g, "\uFFFD") : input;
    const stack: Array<{ tag: string; depth: number }> = [];
    let result = "";
    let lastIndex = 0;

    for (const match of normalizedInput.matchAll(HTML_TAG_SCAN_RE)) {
        const index = match.index ?? 0;
        const fullTag = match[0];
        const isClosing = match[1] === "/";
        const tagName = (match[2] ?? "").toLowerCase();
        const attrs = match[3] ?? "";
        const isSelfClosing = !isClosing && isSelfClosingAttrs(attrs);

        if (stack.length === 0) {
            result += normalizedInput.slice(lastIndex, index);
        }

        if (!isClosing) {
            const isSpoilerStart = parseHtmlTagAttributes(attrs).has("data-mx-spoiler");
            const isIgnoredStart = IGNORED_HTML_CONTAINER_TAGS.has(tagName)
                || Boolean(extraIgnoredTags?.has(tagName))
                || isSpoilerStart;
            if (stack.length > 0) {
                const top = stack[stack.length - 1]!;
                if (top.tag === tagName && !isSelfClosing) {
                    top.depth += 1;
                }
            } else if (isIgnoredStart) {
                if (!isSelfClosing) {
                    stack.push({ tag: tagName, depth: 1 });
                }
                result += isSpoilerStart ? ` ${SPOILER_REMOVED_SENTINEL} ` : " ";
            } else {
                result += fullTag;
            }
        } else if (stack.length > 0) {
            const top = stack[stack.length - 1]!;
            if (top.tag === tagName) {
                top.depth -= 1;
                if (top.depth === 0) {
                    stack.pop();
                }
            }
        } else {
            result += fullTag;
        }

        lastIndex = index + fullTag.length;
    }

    if (stack.length === 0) {
        result += normalizedInput.slice(lastIndex);
    }
    return result;
}

function getVisibleAnchorText(anchor: HTMLAnchorElement): string {
    if (!anchor.querySelector("mx-reply, pre, code, [data-mx-spoiler]")) {
        return anchor.textContent ?? "";
    }
    const clone = anchor.cloneNode(true) as HTMLAnchorElement;
    for (const hidden of Array.from(clone.querySelectorAll("mx-reply, pre, code, [data-mx-spoiler]"))) {
        hidden.remove();
    }
    return clone.textContent ?? "";
}

function extractHttpUrlCandidates(input: string): string[] {
    if (!input) return [];

    const stripped = stripCodeFromPlainText(input);
    const candidates: Array<{ index: number; url: string }> = [];

    for (const match of stripped.matchAll(MARKDOWN_LINK_RE)) {
        const rawHref = match[1];
        if (!rawHref || match.index === undefined) continue;
        const normalized = normalizeHttpUrl(rawHref);
        if (normalized) {
            candidates.push({ index: match.index, url: normalized });
        }
    }

    for (const match of stripped.matchAll(HTTP_URL_RE)) {
        if (match.index === undefined) continue;
        const trimmed = trimTrailingPunctuation(match[0] ?? "");
        if (!trimmed) continue;
        const normalized = normalizeHttpUrl(trimmed);
        if (normalized) {
            candidates.push({ index: match.index, url: normalized });
        }
    }

    candidates.sort((a, b) => a.index - b.index);
    return candidates.map((entry) => entry.url);
}

export function extractFirstHttpUrl(input: string): string | null {
    return extractHttpUrlCandidates(input)[0] ?? null;
}

export function extractFirstSupportedOEmbedUrl(input: string): string | null {
    for (const candidate of extractHttpUrlCandidates(input)) {
        if (isSupportedOEmbedTargetUrl(candidate)) return candidate;
    }
    return null;
}

function extractMatchingAnchorHrefFromHtml(
    input: string,
    acceptUrl: (normalizedUrl: string, rawHref: string) => string | null,
): string | null {
    if (!input) return null;

    if (typeof document !== "undefined") {
        const template = document.createElement("template");
        template.innerHTML = input;
        for (const anchor of Array.from(template.content.querySelectorAll<HTMLAnchorElement>("a[href]"))) {
            if (anchor.closest("mx-reply, pre, code, [data-mx-spoiler]")) continue;
            if (anchor.querySelector("[data-mx-spoiler]")) continue;
            if (!hasVisibleAnchorText(getVisibleAnchorText(anchor))) continue;
            const rawHref = anchor.getAttribute("href") ?? "";
            const normalized = normalizeHttpUrl(rawHref);
            if (!normalized || isMatrixToHost(normalized)) continue;
            const accepted = acceptUrl(normalized, rawHref);
            if (accepted) return accepted;
        }
        return null;
    }

    const stripped = stripIgnoredHtmlRegions(input);
    for (const match of stripped.matchAll(HTML_ANCHOR_RE)) {
        const attrs = match[1] ?? "";
        const innerHtml = match[2] ?? "";
        if (innerHtml.includes(SPOILER_REMOVED_SENTINEL)) continue;
        const parsedAttrs = parseHtmlTagAttributes(attrs);
        if (parsedAttrs.has("data-mx-spoiler")) continue;
        const innerText = decodeHtmlEntities(innerHtml.replace(HTML_TAG_STRIP_RE, ""));
        if (!hasVisibleAnchorText(innerText)) continue;
        const rawHref = decodeHtmlEntities(parsedAttrs.get("href") ?? "");
        const normalized = normalizeHttpUrl(rawHref);
        if (!normalized || isMatrixToHost(normalized)) continue;
        const accepted = acceptUrl(normalized, rawHref);
        if (accepted) return accepted;
    }
    return null;
}

export function extractFirstHttpUrlFromHtml(input: string): string | null {
    return extractMatchingAnchorHrefFromHtml(input, (normalized) => normalized);
}

export function extractFirstSupportedOEmbedUrlFromHtml(input: string): string | null {
    return extractMatchingAnchorHrefFromHtml(input, (_normalized, rawHref) => {
        const trimmed = rawHref.trim();
        return isSupportedOEmbedTargetUrl(trimmed) ? trimmed : null;
    });
}

export function formattedBodyLooksLikePlainText(body: string, formattedBody: string | null): boolean {
    if (!formattedBody) return false;
    if (body.trim() !== formattedBody.trim()) return false;
    return /<[^>]+>/.test(formattedBody);
}

export function extractFirstSupportedOEmbedUrlFromFormattedHtml(input: string): string | null {
    if (!input) return null;
    const fromAnchor = extractFirstSupportedOEmbedUrlFromHtml(input);
    if (fromAnchor) return fromAnchor;

    if (typeof document !== "undefined") {
        const template = document.createElement("template");
        template.innerHTML = input;
        for (const ignored of Array.from(template.content.querySelectorAll("mx-reply, pre, code, [data-mx-spoiler], a"))) {
            ignored.remove();
        }
        return extractFirstSupportedOEmbedUrl(template.content.textContent ?? "");
    }

    const withoutIgnored = stripIgnoredHtmlRegions(input, new Set(["a"])).replaceAll(SPOILER_REMOVED_SENTINEL, " ");
    const plainText = decodeHtmlEntities(withoutIgnored.replace(HTML_TAG_STRIP_RE, " "));
    return extractFirstSupportedOEmbedUrl(plainText);
}

function isValidSafeSlug(segment: string, maxLength: number): boolean {
    return segment.length >= 1
        && segment.length <= maxLength
        && segment !== "."
        && segment !== ".."
        && SAFE_SLUG_RE.test(segment);
}

function extractYouTubeVideoIdFromParsed(parsed: URL, segments: string[]): string | null {
    const host = parsed.hostname.toLowerCase();
    if (host === "youtu.be") {
        const id = segments.length === 1 ? (segments[0] ?? "") : "";
        return YOUTUBE_ID_RE.test(id) ? id : null;
    }

    if (YOUTUBE_WATCH_HOSTS.has(host)) {
        if (segments.length === 1 && segments[0] === "watch") {
            const values = parsed.searchParams.getAll("v");
            if (values.length !== 1) return null;
            const id = values[0] ?? "";
            return YOUTUBE_ID_RE.test(id) ? id : null;
        }
        if (
            segments.length === 2
            && (segments[0] === "shorts" || segments[0] === "embed" || segments[0] === "live")
        ) {
            const id = segments[1] ?? "";
            return YOUTUBE_ID_RE.test(id) ? id : null;
        }
        return null;
    }

    if (YOUTUBE_NOCOOKIE_HOSTS.has(host)) {
        if (segments.length === 2 && segments[0] === "embed") {
            const id = segments[1] ?? "";
            return YOUTUBE_ID_RE.test(id) ? id : null;
        }
    }

    return null;
}

export function extractYouTubeVideoId(rawUrl: string): string | null {
    const parsed = parseCleanHttpsUrl(rawUrl);
    if (!parsed) return null;
    const segments = cleanPathSegments(parsed);
    if (!segments) return null;
    return extractYouTubeVideoIdFromParsed(parsed, segments);
}

function canonicalizeYouTubeTarget(parsed: URL, segments: string[]): string | null {
    const videoId = extractYouTubeVideoIdFromParsed(parsed, segments);
    if (!videoId) return null;
    const startSeconds = extractYouTubeStartSeconds(parsed);
    if (startSeconds !== null) {
        return `https://www.youtube.com/watch?v=${videoId}&start=${startSeconds}`;
    }
    return `https://www.youtube.com/watch?v=${videoId}`;
}

function canonicalizeVimeoTarget(parsed: URL, segments: string[]): string | null {
    const host = parsed.hostname.toLowerCase();
    const queryHashes = parsed.searchParams.getAll("h");
    if (queryHashes.length > 1) return null;
    const queryHash = queryHashes[0] ?? null;
    if (queryHash !== null && !VIMEO_HASH_RE.test(queryHash)) return null;

    let videoId: string | null = null;
    let pathHash: string | null = null;
    if (VIMEO_HOSTS.has(host)) {
        if (segments.length === 1 && VIMEO_ID_RE.test(segments[0] ?? "")) {
            videoId = segments[0]!;
        } else if (
            segments.length === 2
            && VIMEO_ID_RE.test(segments[0] ?? "")
            && VIMEO_HASH_RE.test(segments[1] ?? "")
        ) {
            videoId = segments[0]!;
            pathHash = segments[1]!;
        } else if (
            segments.length === 3
            && segments[0] === "channels"
            && isValidSafeSlug(segments[1] ?? "", 128)
            && VIMEO_ID_RE.test(segments[2] ?? "")
        ) {
            videoId = segments[2]!;
        } else if (
            segments.length === 4
            && segments[0] === "groups"
            && isValidSafeSlug(segments[1] ?? "", 128)
            && segments[2] === "videos"
            && VIMEO_ID_RE.test(segments[3] ?? "")
        ) {
            videoId = segments[3]!;
        } else if (
            segments.length === 4
            && segments[0] === "album"
            && VIMEO_ID_RE.test(segments[1] ?? "")
            && segments[2] === "video"
            && VIMEO_ID_RE.test(segments[3] ?? "")
        ) {
            videoId = segments[3]!;
        } else {
            return null;
        }
    } else if (host === "player.vimeo.com") {
        if (segments.length !== 2 || segments[0] !== "video" || !VIMEO_ID_RE.test(segments[1] ?? "")) {
            return null;
        }
        videoId = segments[1]!;
    } else {
        return null;
    }

    if (pathHash !== null && queryHash !== null && pathHash.toLowerCase() !== queryHash.toLowerCase()) {
        return null;
    }
    const resolvedHash = (pathHash ?? queryHash)?.toLowerCase() ?? null;
    return resolvedHash ? `https://vimeo.com/${videoId}/${resolvedHash}` : `https://vimeo.com/${videoId}`;
}

function canonicalizeSpotifyTarget(parsed: URL, segments: string[]): string | null {
    if (parsed.hostname.toLowerCase() !== "open.spotify.com") return null;
    let kind: string;
    let id: string;
    if (segments.length === 3 && SPOTIFY_INTL_RE.test(segments[0] ?? "")) {
        kind = segments[1] ?? "";
        id = segments[2] ?? "";
    } else if (segments.length === 2) {
        kind = segments[0] ?? "";
        id = segments[1] ?? "";
    } else {
        return null;
    }
    if (!SPOTIFY_KINDS.has(kind) || !SPOTIFY_ID_RE.test(id)) return null;
    return `https://open.spotify.com/${kind}/${id}`;
}

function canonicalizeSoundCloudTarget(parsed: URL, segments: string[]): string | null {
    if (!SOUNDCLOUD_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    if (segments.length !== 2 && segments.length !== 3) return null;
    if (!segments.every((segment) => isValidSafeSlug(segment, 200))) return null;
    if (SOUNDCLOUD_UTILITY_ROUTES.has((segments[0] ?? "").toLowerCase())) return null;

    const queryTokens = parsed.searchParams.getAll("secret_token");
    if (queryTokens.length > 1) return null;
    const querySecretToken = queryTokens[0] ?? null;
    if (querySecretToken !== null && !SOUNDCLOUD_SECRET_TOKEN_RE.test(querySecretToken)) {
        return null;
    }

    const secondSegment = segments[1] ?? "";
    const thirdSegment = segments[2] ?? "";
    const pathSecretToken = segments.length === 3
        && secondSegment.toLowerCase() !== "sets"
        && SOUNDCLOUD_SECRET_TOKEN_RE.test(thirdSegment)
        ? thirdSegment
        : null;

    if (pathSecretToken !== null && querySecretToken !== null && pathSecretToken !== querySecretToken) {
        return null;
    }

    const base = `https://soundcloud.com/${segments.join("/")}`;
    if (pathSecretToken === null && querySecretToken !== null) {
        return `${base}?secret_token=${querySecretToken}`;
    }
    return base;
}

function canonicalizeXTarget(parsed: URL, segments: string[]): string | null {
    if (!X_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    if (
        segments.length === 4
        && segments[0] === "i"
        && segments[1] === "web"
        && segments[2] === "status"
        && STATUS_ID_RE.test(segments[3] ?? "")
    ) {
        return `https://x.com/i/status/${segments[3]!}`;
    }
    if (segments.length === 3 && segments[1] === "status" && STATUS_ID_RE.test(segments[2] ?? "")) {
        const user = segments[0] ?? "";
        if (user === "i" || X_USERNAME_RE.test(user)) {
            return `https://x.com/${user}/status/${segments[2]!}`;
        }
    }
    return null;
}

function canonicalizeTikTokTarget(parsed: URL, segments: string[]): string | null {
    if (!TIKTOK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    if (segments.length !== 3 || segments[1] !== "video") return null;
    const handle = segments[0] ?? "";
    if (!handle.startsWith("@")) return null;
    const user = handle.slice(1);
    if (!isValidSafeSlug(user, 64) || !STATUS_ID_RE.test(segments[2] ?? "")) return null;
    return `https://www.tiktok.com/@${user}/video/${segments[2]!}`;
}

export function canonicalizeOEmbedCacheKey(rawUrl: string): string | null {
    const parsed = parseCleanHttpsUrl(rawUrl);
    if (!parsed) return null;
    const segments = cleanPathSegments(parsed);
    if (!segments) return null;

    return canonicalizeYouTubeTarget(parsed, segments)
        ?? canonicalizeVimeoTarget(parsed, segments)
        ?? canonicalizeSpotifyTarget(parsed, segments)
        ?? canonicalizeSoundCloudTarget(parsed, segments)
        ?? canonicalizeXTarget(parsed, segments)
        ?? canonicalizeTikTokTarget(parsed, segments);
}

export function isSupportedOEmbedTargetUrl(rawUrl: string): boolean {
    return canonicalizeOEmbedCacheKey(rawUrl) !== null;
}

function isAllowedSoundCloudInnerUrl(rawInner: string): boolean {
    const inner = parseCleanHttpsUrl(rawInner);
    if (!inner) return false;
    if (inner.origin !== "https://api.soundcloud.com") return false;
    if (!SOUNDCLOUD_API_PATH_RE.test(inner.pathname)) return false;
    if (inner.hash !== "" || inner.search.length > 128) return false;

    const seenInnerKeys = new Set<string>();
    for (const [key, value] of inner.searchParams.entries()) {
        if (key !== "secret_token" || seenInnerKeys.has(key)) return false;
        seenInnerKeys.add(key);
        if (!SOUNDCLOUD_SECRET_TOKEN_RE.test(value)) return false;
    }
    return true;
}

export function getClientEmbedProvider(rawUrl: string): ClientEmbedProvider | null {
    const parsed = parseCleanHttpsUrl(rawUrl);
    if (!parsed) return null;
    if (parsed.hash !== "") return null;

    if (parsed.origin === "https://www.youtube-nocookie.com") {
        if (parsed.search.length > MAX_EMBED_QUERY_LENGTH) return null;
        if (!YOUTUBE_EMBED_PATH_RE.test(parsed.pathname)) return null;
        const seenKeys = new Set<string>();
        for (const [key, value] of parsed.searchParams.entries()) {
            if (!ALLOWED_YOUTUBE_EMBED_QUERY_KEYS.has(key) || seenKeys.has(key)) return null;
            seenKeys.add(key);
            if (key === "start") {
                if (!YOUTUBE_START_PARAM_RE.test(value)) return null;
            } else if (value !== "0" && value !== "1") {
                return null;
            }
        }
        return "youtube";
    }

    if (parsed.origin === "https://player.vimeo.com") {
        if (parsed.search.length > MAX_EMBED_QUERY_LENGTH) return null;
        if (!VIMEO_EMBED_PATH_RE.test(parsed.pathname)) return null;
        const seenKeys = new Set<string>();
        let hasDnt = false;
        for (const [key, value] of parsed.searchParams.entries()) {
            if (!ALLOWED_VIMEO_EMBED_QUERY_KEYS.has(key) || seenKeys.has(key)) return null;
            seenKeys.add(key);
            if (key === "dnt") {
                if (value !== "1") return null;
                hasDnt = true;
            } else if (key === "autoplay") {
                if (value !== "0" && value !== "1") return null;
            } else if (key === "h") {
                if (!VIMEO_HASH_RE.test(value)) return null;
            }
        }
        return hasDnt ? "vimeo" : null;
    }

    if (parsed.origin === "https://open.spotify.com") {
        if (parsed.search !== "") return null;
        return SPOTIFY_EMBED_PATH_RE.test(parsed.pathname) ? "spotify" : null;
    }

    if (parsed.origin === "https://w.soundcloud.com") {
        if (parsed.pathname !== "/player/") return null;
        if (parsed.search.length > MAX_SOUNDCLOUD_EMBED_QUERY_LENGTH) return null;
        const seenKeys = new Set<string>();
        let hasUrl = false;
        for (const [key, value] of parsed.searchParams.entries()) {
            if (!ALLOWED_SOUNDCLOUD_EMBED_QUERY_KEYS.has(key) || seenKeys.has(key)) return null;
            seenKeys.add(key);
            if (key === "url") {
                if (!isAllowedSoundCloudInnerUrl(value)) return null;
                hasUrl = true;
            } else if (value !== "true" && value !== "false") {
                return null;
            }
        }
        return hasUrl ? "soundcloud" : null;
    }

    return null;
}

export function isAllowedClientEmbedUrl(rawUrl: string): boolean {
    return getClientEmbedProvider(rawUrl) !== null;
}

function normalizeYouTubeTimestampSeconds(seconds: number): number | null {
    return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= MAX_YOUTUBE_START_SECONDS
        ? seconds
        : null;
}

function parseYouTubeTimestampSeconds(value: string | null): number | null {
    const trimmed = value?.trim().toLowerCase();
    if (!trimmed || trimmed.length > MAX_TIMESTAMP_TOKEN_LENGTH) return null;

    if (/^\d+$/.test(trimmed)) {
        return normalizeYouTubeTimestampSeconds(Number.parseInt(trimmed, 10));
    }

    const clockMatch = /^(\d+):([0-5]?\d)(?::([0-5]?\d))?$/.exec(trimmed);
    if (clockMatch) {
        const first = clockMatch[1] ?? "0";
        const second = clockMatch[2] ?? "0";
        const third = clockMatch[3];
        const seconds = third
            ? (Number.parseInt(first, 10) * 3600) + (Number.parseInt(second, 10) * 60) + Number.parseInt(third, 10)
            : (Number.parseInt(first, 10) * 60) + Number.parseInt(second, 10);
        return normalizeYouTubeTimestampSeconds(seconds);
    }

    const durationMatch = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(trimmed);
    if (!durationMatch) return null;

    const [, hours = "0", minutes = "0", secondsPart = "0"] = durationMatch;
    const seconds = (Number.parseInt(hours, 10) * 3600)
        + (Number.parseInt(minutes, 10) * 60)
        + Number.parseInt(secondsPart, 10);
    return normalizeYouTubeTimestampSeconds(seconds);
}

function extractYouTubeStartSeconds(parsed: URL): number | null {
    const searchStart = parseYouTubeTimestampSeconds(parsed.searchParams.get("start"));
    if (searchStart !== null) return searchStart;

    const searchTimestamp = parseYouTubeTimestampSeconds(parsed.searchParams.get("t"));
    if (searchTimestamp !== null) return searchTimestamp;

    const hash = parsed.hash.startsWith("#") ? parsed.hash.slice(1) : parsed.hash;
    if (!hash) return null;

    const hashParams = new URLSearchParams(hash);
    return parseYouTubeTimestampSeconds(hashParams.get("start"))
        ?? parseYouTubeTimestampSeconds(hashParams.get("t"))
        ?? parseYouTubeTimestampSeconds(hash);
}

export function buildYouTubeEmbedUrl(rawUrl: string): string | null {
    const parsed = parseCleanHttpsUrl(rawUrl);
    if (!parsed) return null;
    const segments = cleanPathSegments(parsed);
    if (!segments) return null;
    const videoId = extractYouTubeVideoIdFromParsed(parsed, segments);
    if (!videoId) return null;

    const embed = new URL(`https://www.youtube-nocookie.com/embed/${videoId}`);
    embed.searchParams.set("autoplay", "1");
    embed.searchParams.set("rel", "0");
    embed.searchParams.set("modestbranding", "1");

    const startSeconds = extractYouTubeStartSeconds(parsed);
    if (startSeconds !== null) {
        embed.searchParams.set("start", String(startSeconds));
    }

    return embed.toString();
}
