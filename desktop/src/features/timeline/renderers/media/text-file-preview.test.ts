import { describe, expect, it } from "vitest";
import {
    decodeTextFilePreview,
    textFileLanguage,
    TEXT_FILE_DOWNLOAD_LIMIT,
    TEXT_FILE_PREVIEW_LIMIT,
} from "./text-file-preview";

describe("text attachment formats", () => {
    it.each([
        ["settings.JSON", "application/octet-stream", "json"],
        ["main.tsx", null, "typescript"],
        ["README.md", null, "markdown"],
        ["Cargo.toml", null, "ini"],
        ["Dockerfile.dev", null, "dockerfile"],
        ["Makefile", null, "makefile"],
        [".env.local", null, "bash"],
        ["LICENSE", null, "plaintext"],
        ["attachment", "Text/Plain; charset=utf-8", "plaintext"],
        ["response", "application/problem+json", "json"],
        ["feed", "application/atom+xml", "xml"],
        ["archive.zip", "application/zip", null],
        ["file.constructor", "application/octet-stream", null],
        ["file.__proto__", null, null],
    ])("detects %s (%s)", (filename, mimeType, language) => {
        expect(textFileLanguage(filename, mimeType)).toBe(language);
    });
});

describe("text attachment decoding", () => {
    it("decodes Unicode text, BOMs, and empty files", () => {
        const text = "const greeting = 'Hello 🌍';\n";
        expect(decodeTextFilePreview(new TextEncoder().encode(text).buffer)).toEqual({ text, truncated: false });
        expect(decodeTextFilePreview(new Uint8Array([0xef, 0xbb, 0xbf, 65]).buffer)?.text).toBe("A");
        expect(decodeTextFilePreview(new Uint8Array([0xff, 0xfe, 65, 0]).buffer)?.text).toBe("A");
        expect(decodeTextFilePreview(new Uint8Array([0xfe, 0xff, 0, 65]).buffer)?.text).toBe("A");
        expect(decodeTextFilePreview(new ArrayBuffer(0))).toEqual({ text: "", truncated: false });
    });

    it("rejects binary files and malformed encodings even with a text filename", () => {
        expect(decodeTextFilePreview(new Uint8Array([0x50, 0x4b, 3, 4, 0]).buffer)).toBeNull();
        expect(decodeTextFilePreview(new Uint8Array([0xc3, 0x28]).buffer)).toBeNull();
        expect(decodeTextFilePreview(new Uint8Array([0xff, 0xfe, 65]).buffer)).toBeNull();
        expect(decodeTextFilePreview(new ArrayBuffer(TEXT_FILE_DOWNLOAD_LIMIT + 1))).toBeNull();
    });

    it("truncates at the preview budget without corrupting a multibyte character", () => {
        const prefix = "x".repeat(TEXT_FILE_PREVIEW_LIMIT - 1);
        const bytes = new TextEncoder().encode(`${prefix}🌍remaining text`);
        expect(decodeTextFilePreview(bytes.buffer)).toEqual({ text: prefix, truncated: true });
        const exact = new TextEncoder().encode("x".repeat(TEXT_FILE_PREVIEW_LIMIT));
        expect(decodeTextFilePreview(exact.buffer)?.truncated).toBe(false);
    });
});
