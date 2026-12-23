import { describe, expect, it } from "vitest";
import { cleanTrackingUrl, createTrackingUrlCleaner, isParameterOnlyRemoval } from "./clean-tracking-url";
import { DEFAULT_URL_CLEANUP_POLICY as on, DISABLED_URL_CLEANUP_POLICY as off } from "./policy";

describe("tracking URL cleanup", () => {
    it.each([
        ["https://example.org/p?id=42&utm_source=chat&fbclid=abc#section", "https://example.org/p?id=42#section"],
        ["HTTP://Example.org:80/a%2Fb?utm_source=x&q=a%20b&q=a+b&empty=&flag#?utm_source=x&x=y", "HTTP://Example.org:80/a%2Fb?q=a%20b&q=a+b&empty=&flag#?utm_source=x&x=y"],
        ["https://example.org/?utm_source=x&utm_source=y&a=%2F&a=é", "https://example.org/?a=%2F&a=é"],
        ["https://eneba.com/?utm_source=protected&utm_medium=remove", "https://eneba.com/?utm_source=protected"],
        ["https://hobbygames.ru/?utm_source=x&utm_campaign=y&fbclid=z", "https://hobbygames.ru/?utm_source=x&utm_campaign=y"],
        ["https://msn.com/?ocid=protected&utm_source=x", "https://msn.com/?ocid=protected"],
        ["https://youtube.com/watch?v=abc&t=30&list=xyz&utm_source=x", "https://youtube.com/watch?v=abc&t=30&list=xyz"],
    ])("cleans only applicable query bytes: %s", (input, expected) => {
        expect(cleanTrackingUrl(input, on).url).toBe(expected);
        expect(cleanTrackingUrl(expected, on)).toEqual({ url: expected, changed: false });
        expect(cleanTrackingUrl(input, off)).toEqual({ url: input, changed: false });
    });

    it.each([
        "https://example.org:443/path?unknown=1&auth=secret&token=capability#ref",
        "https://matrix.to/#/!room:example.org?via=a.example&via=b.example&utm_source=x",
        "https://matrix.to/?via=a&via=b&utm_source=x#room",
        "matrix:r/room:example.org?via=a&via=b&utm_source=x",
        "https://example.org/?X-Amz-Signature=abc&utm_source=x",
        "https://example.org/?X-Goog-Signature=abc&utm_source=x",
        "https://example.org/?AWSAccessKeyId=abc&Signature=xyz&utm_source=x",
        "https://example.org/?GoogleAccessId=abc&Signature=xyz&utm_source=x",
        "https://example.blob.core.windows.net/p?sv=2025&sig=abc&sp=r&utm_source=x",
        "https://example.org/?a=%zz&utm_source=x",
        "https://example.org/?a=%C0%AF&utm_source=x",
        "https://example.org/?a=1&&utm_source=x",
        "https://example.org/?utm_source=x&",
        "https://example.org/?",
        "https://example.org/#?utm_source=x",
        "https://example.org:invalid/?utm_source=x",
        "https://example.org/?utm_source=x" + "x".repeat(16_384),
    ])("preserves excluded or invalid input: %s", (input) => {
        expect(cleanTrackingUrl(input, on)).toEqual({ url: input, changed: false });
    });

    it("delegates domains, regex, duplicates, exceptions, priority and badfilter to AdGuard", () => {
        const clean = createTrackingUrlCleaner([
            "$removeparam=/^utm_/",
            "||shop.example^$removeparam=ref",
            "$removeparam=campaign,domain=shop.example",
            "@@||protected.example^$removeparam=/^utm_/",
            "$removeparam=disabled",
            "$removeparam=disabled,badfilter",
            "||priority.example^$removeparam=ref,important",
            "@@||priority.example^$removeparam=ref",
            "$removeparam=~id",
            "||all.example^$removeparam",
        ].join("\n"));
        expect(clean("https://shop.example/?ref=a&ref=b&campaign=c&id=1&utm_other=x&disabled=y", on).url).toBe("https://shop.example/?id=1&disabled=y");
        expect(clean("https://other.example/?ref=a&campaign=c&utm_other=x", on).url).toBe("https://other.example/?ref=a&campaign=c");
        expect(clean("https://protected.example/?utm_other=x", on).changed).toBe(false);
        expect(clean("https://priority.example/?ref=a", on).url).toBe("https://priority.example/");
        expect(clean("https://all.example/?id=1&other=x", on).changed).toBe(false);
    });

    it.each(["document", "urlblock", "genericblock"])("honors %s exceptions", (modifier) => {
        const clean = createTrackingUrlCleaner(`$removeparam=utm_source\n@@||protected.example^$${modifier}`);
        expect(clean("https://protected.example/?utm_source=x", on).changed).toBe(false);
    });

    it("guards against normalization, reordering, additions and changed duplicates", () => {
        const original = "https://Example.org/p?a=1&a=2&b=%20&utm_source=x";
        expect(isParameterOnlyRemoval(original, "https://Example.org/p?a=1&a=2&b=%20")).toBe(true);
        for (const output of ["https://example.org/p?a=1", "https://Example.org/p?a=2&a=1", "https://Example.org/p?b=+", "https://Example.org/p?a=1&a=1", "https://Example.org/p?new=1"]) {
            expect(isParameterOnlyRemoval(original, output)).toBe(false);
        }
    });

    it("preserves URLs whose query-dependent exception would disappear on a later pass", () => {
        const clean = createTrackingUrlCleaner("$removeparam=utm_source\n$removeparam=ref\n@@utm_source=keep$removeparam=ref");
        const original = "https://example.org/?utm_source=keep&ref=protected";
        const result = clean(original, on);
        expect(result).toEqual({ url: original, changed: false });
        expect(clean(result.url, on)).toEqual(result);
    });
});
