export const MAX_REMOTE_ANIMATED_IMAGE_URL_BYTES = 2048;

const REMOTE_GIF_EXTENSIONS = [".gif", ".webp"] as const;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F-\u009F]/;
const NUMERIC_HOST_PATTERN = /^(?:\d+|0x[\da-f]+)(?:\.(?:\d+|0x[\da-f]+))*$/i;
const STRICT_IPV4_PATTERN = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const HEX_SEGMENT_PATTERN = /^[\da-f]{1,4}$/i;
const utf8Encoder = new TextEncoder();

function parseStrictIpv4Octets(value: string): [number, number, number, number] | null {
    if (!STRICT_IPV4_PATTERN.test(value)) return null;
    const parts = value.split(".");
    if (parts.length !== 4) return null;
    const octets: number[] = [];
    for (const part of parts) {
        if (part.length > 1 && part.startsWith("0")) return null;
        const parsed = Number(part);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 255) return null;
        octets.push(parsed);
    }
    return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isPublicIpv4Octets(a: number, b: number, c: number): boolean {
    return !(
        a === 0
        || a === 10
        || a === 127
        || a >= 224
        || (a === 169 && b === 254)
        || (a === 100 && b >= 64 && b <= 127)
        || (a === 172 && b >= 16 && b <= 31)
        || (a === 192 && (
            b === 168
            || (b === 0 && (c === 0 || c === 2))
            || (b === 88 && c === 99)
        ))
        || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
        || (a === 203 && b === 0 && c === 113)
    );
}

function expandIpv6Side(part: string): number[] | null {
    if (part === "") return [];
    const tokens = part.split(":");
    const segments: number[] = [];
    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index]!;
        if (token.includes(".")) {
            if (index !== tokens.length - 1) return null;
            const octets = parseStrictIpv4Octets(token);
            if (!octets) return null;
            segments.push((octets[0] << 8) | octets[1]);
            segments.push((octets[2] << 8) | octets[3]);
            continue;
        }
        if (!HEX_SEGMENT_PATTERN.test(token)) return null;
        segments.push(Number.parseInt(token, 16));
    }
    return segments;
}

function parseIpv6Segments(raw: string): number[] | null {
    let body = raw;
    if (raw.startsWith("[") || raw.endsWith("]")) {
        if (!raw.startsWith("[") || !raw.endsWith("]")) return null;
        body = raw.slice(1, -1);
    }
    if (!body || body.includes("%") || !body.includes(":")) return null;

    const halves = body.split("::");
    if (halves.length > 2) return null;

    if (halves.length === 1) {
        const segments = expandIpv6Side(halves[0]!);
        return segments && segments.length === 8 ? segments : null;
    }

    const leftRaw = halves[0]!;
    const rightRaw = halves[1]!;
    if (leftRaw.includes(".")) return null;
    const left = expandIpv6Side(leftRaw);
    const right = expandIpv6Side(rightRaw);
    if (!left || !right) return null;

    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    return [...left, ...Array<number>(missing).fill(0), ...right];
}

function isPublicIpv6Segments(segments: readonly number[]): boolean {
    const a = segments[0]!;
    const b = segments[1]!;
    const isIpv4Mapped = (
        a === 0
        && b === 0
        && segments[2] === 0
        && segments[3] === 0
        && segments[4] === 0
        && segments[5] === 0xffff
    );
    // Reject all IPv4-mapped IPv6 literals (both dotted-quad and WHATWG hex forms)
    // and any address outside global unicast (2000::/3).
    if (isIpv4Mapped || (a & 0xe000) !== 0x2000) return false;
    // Exclude 6to4 (2002::/16), IETF protocol assignments (2001:0000::/23, covering
    // Teredo 2001::/32 and ORCHID 2001:10::/28), documentation 2001:db8::/32, and 3fff::/20.
    if (a === 0x2002) return false;
    if (a === 0x2001 && (b < 0x0200 || b === 0x0db8)) return false;
    if (a === 0x3fff && b < 0x1000) return false;
    return true;
}

function hasExplicitPortInAuthority(authority: string): boolean {
    if (authority.startsWith("[")) {
        const closingBracket = authority.indexOf("]");
        if (closingBracket === -1) return true;
        return authority.slice(closingBracket + 1).includes(":");
    }
    return authority.includes(":");
}

function hasAllowedExtension(pathname: string): boolean {
    const lower = pathname.toLowerCase();
    return REMOTE_GIF_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

export function isIpLiteralHost(hostname: string): boolean {
    const host = hostname.trim().toLowerCase();
    if (!host) return false;
    return host.startsWith("[") || host.endsWith("]") || host.includes(":") || NUMERIC_HOST_PATTERN.test(host);
}

export function isPublicImageHost(hostname: string): boolean {
    if (CONTROL_CHAR_PATTERN.test(hostname) || hostname.includes("\\")) return false;
    const host = hostname.trim().toLowerCase();
    if (!host || /\s/.test(host)) return false;

    if (host.startsWith("[") || host.endsWith("]") || host.includes(":")) {
        const segments = parseIpv6Segments(host);
        return segments !== null && isPublicIpv6Segments(segments);
    }

    if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) {
        return false;
    }

    if (NUMERIC_HOST_PATTERN.test(host)) {
        try {
            const normalized = new URL(`https://${host}`).hostname;
            const octets = parseStrictIpv4Octets(normalized);
            return octets !== null && isPublicIpv4Octets(octets[0], octets[1], octets[2]);
        } catch {
            return false;
        }
    }

    return (
        host.includes(".")
        && host !== "home.arpa"
        && !host.endsWith(".home.arpa")
        && !host.endsWith(".localhost")
        && !host.endsWith(".local")
        && !host.endsWith(".internal")
    );
}

export function standaloneRemoteAnimatedImage(body: string): URL | null {
    const trimmed = body.trim();
    if (!trimmed || /\s/.test(trimmed)) return null;

    let url: URL;
    try {
        url = new URL(trimmed);
    } catch {
        return null;
    }

    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (!hasAllowedExtension(url.pathname)) return null;
    return url;
}

export function normalizeProxyableRemoteAnimatedImageUrl(raw: string): string | null {
    if (typeof raw !== "string" || CONTROL_CHAR_PATTERN.test(raw)) return null;
    const trimmed = raw.trim();
    if (!trimmed || /\s/.test(trimmed) || trimmed.includes("\\")) return null;
    if (utf8Encoder.encode(trimmed).length > MAX_REMOTE_ANIMATED_IMAGE_URL_BYTES) return null;
    if (trimmed.slice(0, 8).toLowerCase() !== "https://") return null;

    const afterScheme = trimmed.slice(8);
    const authority = afterScheme.split(/[/?#]/, 1)[0] ?? "";
    if (
        !authority
        || authority.includes("@")
        || hasExplicitPortInAuthority(authority)
        || authority.startsWith(".")
        || authority.endsWith(".")
        || authority.includes("..")
    ) {
        return null;
    }

    let url: URL;
    try {
        url = new URL(trimmed);
    } catch {
        return null;
    }

    if (url.protocol !== "https:" || url.username || url.password || url.port !== "") {
        return null;
    }
    if (
        !url.hostname
        || url.hostname.startsWith(".")
        || url.hostname.endsWith(".")
        || url.hostname.includes("..")
    ) {
        return null;
    }
    if (isIpLiteralHost(url.hostname) || !isPublicImageHost(url.hostname)) return null;
    if (!hasAllowedExtension(url.pathname)) return null;
    if (utf8Encoder.encode(url.href).length > MAX_REMOTE_ANIMATED_IMAGE_URL_BYTES) return null;

    url.hash = "";
    const canonical = url.href;
    if (utf8Encoder.encode(canonical).length > MAX_REMOTE_ANIMATED_IMAGE_URL_BYTES) return null;
    return canonical;
}

export function extractStandaloneRemoteGifUrl(body: string): string | null {
    return normalizeProxyableRemoteAnimatedImageUrl(body);
}

export function remoteAnimatedImageMimeType(url: string): "image/gif" | "image/webp" {
    try {
        return new URL(url).pathname.toLowerCase().endsWith(".webp") ? "image/webp" : "image/gif";
    } catch {
        return "image/gif";
    }
}
