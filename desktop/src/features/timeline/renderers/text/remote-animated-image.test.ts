import { describe, expect, it } from "vitest";
import {
    extractStandaloneRemoteGifUrl,
    isPublicImageHost,
    MAX_REMOTE_ANIMATED_IMAGE_URL_BYTES,
    normalizeProxyableRemoteAnimatedImageUrl,
    remoteAnimatedImageMimeType,
} from "./remote-animated-image";

describe("remote animated image helpers", () => {
    it("extracts standalone remote GIF and WebP URLs and strips fragments", () => {
        expect(extractStandaloneRemoteGifUrl(" https://example.test/dance.gif ")).toBe("https://example.test/dance.gif");
        expect(extractStandaloneRemoteGifUrl("https://example.test/dance.webp")).toBe("https://example.test/dance.webp");
        expect(extractStandaloneRemoteGifUrl("https://example.test/dance.gif#frame-1")).toBe("https://example.test/dance.gif");
        expect(normalizeProxyableRemoteAnimatedImageUrl("https://example.test/dance.gif#a"))
            .toBe(normalizeProxyableRemoteAnimatedImageUrl("https://example.test/dance.gif#b"));
        expect(normalizeProxyableRemoteAnimatedImageUrl("https://example.test/dance.GIF?v=2#top"))
            .toBe("https://example.test/dance.GIF?v=2");
    });

    it("accepts public IPv4, IPv6, and domain hosts", () => {
        expect(isPublicImageHost("media1.tenor.com")).toBe(true);
        expect(isPublicImageHost("not-home.arpa.example.org")).toBe(true);
        expect(isPublicImageHost("internal.example.org")).toBe(true);
        expect(isPublicImageHost("8.8.8.8")).toBe(true);
        expect(isPublicImageHost("100.63.255.255")).toBe(true);
        expect(isPublicImageHost("100.128.0.1")).toBe(true);
        expect(isPublicImageHost("2606:4700:4700::1111")).toBe(true);
        expect(isPublicImageHost("[2606:4700:4700::1111]")).toBe(true);
        expect(isPublicImageHost("[3fff:1000::1]")).toBe(true);
    });

    it("rejects non-standalone or non-remote image URLs", () => {
        expect(extractStandaloneRemoteGifUrl("look https://example.test/dance.gif")).toBeNull();
        expect(extractStandaloneRemoteGifUrl("mxc://example.test/dance.gif")).toBeNull();
        expect(extractStandaloneRemoteGifUrl("https://example.test/dance.png")).toBeNull();
        expect(extractStandaloneRemoteGifUrl("not a url")).toBeNull();
    });

    it("rejects explicit ports, credentials, backslashes, control characters, malformed dots, and oversized URLs", () => {
        expect(normalizeProxyableRemoteAnimatedImageUrl("https://example.test:8443/dance.gif")).toBeNull();
        expect(normalizeProxyableRemoteAnimatedImageUrl("https://example.test:443/dance.gif")).toBeNull();
        expect(normalizeProxyableRemoteAnimatedImageUrl("https://[2606:4700:4700::1111]:443/dance.gif")).toBeNull();
        expect(normalizeProxyableRemoteAnimatedImageUrl("https://user:pass@example.test/dance.gif")).toBeNull();
        expect(normalizeProxyableRemoteAnimatedImageUrl("https://@example.test/dance.gif")).toBeNull();
        expect(normalizeProxyableRemoteAnimatedImageUrl("https://example.test\\dance.gif")).toBeNull();
        expect(normalizeProxyableRemoteAnimatedImageUrl("https://example.test/da\u0007nce.gif")).toBeNull();
        expect(normalizeProxyableRemoteAnimatedImageUrl("https://example.test/dance.gif\n")).toBeNull();
        expect(normalizeProxyableRemoteAnimatedImageUrl("\u0000https://example.test/dance.gif")).toBeNull();
        expect(normalizeProxyableRemoteAnimatedImageUrl("https://example.test/da\u007fnce.gif")).toBeNull();
        expect(normalizeProxyableRemoteAnimatedImageUrl("https://example.test/da\u0085nce.gif")).toBeNull();
        expect(normalizeProxyableRemoteAnimatedImageUrl("https://8.8.8.8/dance.gif")).toBeNull();
        expect(normalizeProxyableRemoteAnimatedImageUrl("https://[2606:4700:4700::1111]/dance.gif")).toBeNull();
        expect(normalizeProxyableRemoteAnimatedImageUrl("https://.example.test/dance.gif")).toBeNull();
        expect(normalizeProxyableRemoteAnimatedImageUrl("https://example.test./dance.gif")).toBeNull();
        expect(normalizeProxyableRemoteAnimatedImageUrl("https://a..example.test/dance.gif")).toBeNull();

        const prefix = "https://example.test/";
        const suffix = ".gif";
        const exact = `${prefix}${"a".repeat(MAX_REMOTE_ANIMATED_IMAGE_URL_BYTES - prefix.length - suffix.length)}${suffix}`;
        const tooLong = `${prefix}${"a".repeat(MAX_REMOTE_ANIMATED_IMAGE_URL_BYTES - prefix.length - suffix.length + 1)}${suffix}`;
        expect(new TextEncoder().encode(exact).length).toBe(MAX_REMOTE_ANIMATED_IMAGE_URL_BYTES);
        expect(normalizeProxyableRemoteAnimatedImageUrl(exact)).toBe(exact);
        expect(normalizeProxyableRemoteAnimatedImageUrl(tooLong)).toBeNull();

        // Multi-byte UTF-8 characters that push byte length past 2048 even when JS string length is shorter.
        const multiByte = `${prefix}${"é".repeat(1100)}${suffix}`;
        expect(multiByte.length).toBeLessThan(MAX_REMOTE_ANIMATED_IMAGE_URL_BYTES);
        expect(normalizeProxyableRemoteAnimatedImageUrl(multiByte)).toBeNull();
    });

    it("resolves the preview MIME type from the URL extension", () => {
        expect(remoteAnimatedImageMimeType("https://example.test/dance.webp")).toBe("image/webp");
        expect(remoteAnimatedImageMimeType("https://example.test/dance.gif")).toBe("image/gif");
        expect(remoteAnimatedImageMimeType("not a url")).toBe("image/gif");
    });

    it.each([
        "http://public.example/picture.gif",
        "https://localhost/picture.gif",
        "https://a.localhost./picture.gif",
        "https://printer.local/picture.gif",
        "https://metadata.internal/picture.gif",
        "https://home.arpa/picture.gif",
        "https://router.home.arpa/picture.gif",
        "https://0.1.2.3/picture.gif",
        "https://10.0.0.1/picture.gif",
        "https://100.64.0.1/picture.gif",
        "https://127.0.0.1/picture.gif",
        "https://127.1/picture.gif",
        "https://169.254.169.254/picture.gif",
        "https://172.16.0.1/picture.gif",
        "https://192.0.0.1/picture.gif",
        "https://192.0.2.1/picture.gif",
        "https://192.88.99.1/picture.gif",
        "https://192.168.20.10/picture.webp",
        "https://198.18.0.1/picture.gif",
        "https://198.51.100.1/picture.gif",
        "https://203.0.113.1/picture.gif",
        "https://224.0.0.1/picture.gif",
        "https://240.0.0.1/picture.gif",
        "https://[::]/picture.gif",
        "https://[::1]/picture.gif",
        "https://[::ffff:127.0.0.1]/picture.gif",
        "https://[::ffff:7f00:0001]/picture.gif",
        "https://[::ffff:c0a8:0010]/picture.webp",
        "https://[fd00::1]/picture.gif",
        "https://[fe80::1]/picture.gif",
        "https://[ff02::1]/picture.gif",
        "https://[2002:7f00:1::]/picture.gif",
        "https://[2001::1]/picture.gif",
        "https://[2001:10::1]/picture.gif",
        "https://[2001:1f:ffff::1]/picture.gif",
        "https://[2001:db8::1]/picture.gif",
        "https://[3fff::1]/picture.gif",
        "https://[3fff:0fff::1]/picture.gif",
    ])("rejects non-public or cleartext preview locations (%s)", (url) => {
        expect(extractStandaloneRemoteGifUrl(url)).toBeNull();
    });

    it.each([
        "",
        ".",
        "localhost",
        "127.1",
        "192.88.99.1",
        "198.51.100.10",
        "203.0.113.5",
        "::ffff:127.0.0.1",
        "::ffff:7f00:1",
        "[::ffff:127.0.0.1]",
        "[::ffff:c0a8:10]",
        "[2001:db8::1",
        "2001:db8::1",
        "2001:10::1",
        "3fff::1",
        "3fff:0fff::1",
        "example.test.",
        ".example.test",
        "a..example.test",
    ])("marks %s as non-public in isPublicImageHost", (host) => {
        expect(isPublicImageHost(host)).toBe(false);
    });
});
