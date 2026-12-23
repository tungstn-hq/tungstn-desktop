// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreCommandError } from "@/core/bridge/common";
import {
    cleanupComposerTestDom,
    Composer,
    type ComposerTestDom,
    mockGetMediaUploadConfig,
    mockSendUploadedAttachment,
    mockUploadAttachment,
    mockUploadAttachmentFile,
    setupComposerTestDom,
} from "./composer-test-harness";

function hasAriaLabel(container: HTMLElement, label: string): boolean {
    return Array.from(container.querySelectorAll("[aria-label]")).some(
        (element) => element.getAttribute("aria-label") === label,
    );
}

describe("Composer native attachment upload", () => {
    let container: HTMLDivElement;
    let root: ComposerTestDom["root"];
    let testDom: ComposerTestDom;

    beforeEach(() => {
        testDom = setupComposerTestDom();
        container = testDom.container;
        root = testDom.root;
    });

    afterEach(async () => {
        await cleanupComposerTestDom(testDom);
    });

    it("uploads via native file path before sending when Electron can resolve the selected file", async () => {
        const uploaded = {
            filename: "photo.png",
            mime_type: "image/png",
            size: 5,
            source_json: null,
            url: "mxc://example.org/photo.png",
        };
        mockUploadAttachmentFile.mockResolvedValue(uploaded);
        await act(async () => {
            root.render(
                createElement(Composer, {
                    roomId: "!room:example.com",
                    clientId: "client",
                    effectiveEmojiEntries: [],
                    emoticonMap: new Map(),
                    customGifResults: [],
                    replyingTo: null,
                    onClearReply: vi.fn(),
                    onScrollToBottom: vi.fn(),
                }),
            );
        });

        const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement | null;
        expect(fileInput).not.toBeNull();
        if (!fileInput) throw new Error("file input not found");

        const file = new File(["hello"], "photo.png", { type: "image/png" });
        Object.defineProperty(fileInput, "files", {
            configurable: true,
            value: [file],
        });

        await act(async () => {
            fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        });

        const submitButton = container.querySelector('[data-testid="submit"]');
        expect(submitButton).not.toBeNull();
        await act(async () => {
            submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(mockUploadAttachmentFile).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            file,
            "photo.png",
            "image/png",
            expect.any(String),
        );
        expect(mockUploadAttachment).not.toHaveBeenCalled();
        expect(mockSendUploadedAttachment).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            uploaded,
            null,
        );
    });

    it("rejects files larger than the homeserver upload limit before native upload", async () => {
        mockGetMediaUploadConfig.mockResolvedValue({ maxUploadBytes: 50 });
        await act(async () => {
            root.render(
                createElement(Composer, {
                    roomId: "!room:example.com",
                    clientId: "client",
                    effectiveEmojiEntries: [],
                    emoticonMap: new Map(),
                    customGifResults: [],
                    replyingTo: null,
                    onClearReply: vi.fn(),
                    onScrollToBottom: vi.fn(),
                }),
            );
        });

        const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement | null;
        expect(fileInput).not.toBeNull();
        if (!fileInput) throw new Error("file input not found");

        const file = new File(["x".repeat(101)], "too-large.dmg", {
            type: "application/x-apple-diskimage",
        });
        Object.defineProperty(fileInput, "files", {
            configurable: true,
            value: [file],
        });

        await act(async () => {
            fileInput.dispatchEvent(new Event("change", { bubbles: true }));
            await Promise.resolve();
        });

        const expectedError = "too-large.dmg is too large. Maximum upload file size is 50 B, file size is 101 B.";
        expect(container.textContent).toContain("too-large.dmg");
        expect(container.textContent).toContain("Too large");
        expect(container.textContent).toContain(expectedError);
        expect(hasAriaLabel(container, expectedError)).toBe(true);
        expect(container.querySelector('[aria-label="Retry too-large.dmg"]')).toBeNull();
        expect(mockUploadAttachmentFile).not.toHaveBeenCalled();
        expect(mockUploadAttachment).not.toHaveBeenCalled();
        expect(mockSendUploadedAttachment).not.toHaveBeenCalled();

        const removeButton = container.querySelector('[aria-label="Remove too-large.dmg"]');
        expect(removeButton).not.toBeNull();
        await act(async () => {
            removeButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(container.textContent).not.toContain("too-large.dmg");
        expect(container.textContent).not.toContain(expectedError);
    });

    it("summarizes multiple oversized files while keeping per-file error details on each chip", async () => {
        mockGetMediaUploadConfig.mockResolvedValue({ maxUploadBytes: 50 });
        await act(async () => {
            root.render(
                createElement(Composer, {
                    roomId: "!room:example.com",
                    clientId: "client",
                    effectiveEmojiEntries: [],
                    emoticonMap: new Map(),
                    customGifResults: [],
                    replyingTo: null,
                    onClearReply: vi.fn(),
                    onScrollToBottom: vi.fn(),
                }),
            );
        });

        const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement | null;
        expect(fileInput).not.toBeNull();
        if (!fileInput) throw new Error("file input not found");

        const firstFile = new File(["x".repeat(60)], "first.mov", { type: "video/quicktime" });
        const secondFile = new File(["x".repeat(101)], "second.dmg", {
            type: "application/x-apple-diskimage",
        });
        Object.defineProperty(fileInput, "files", {
            configurable: true,
            value: [firstFile, secondFile],
        });

        await act(async () => {
            fileInput.dispatchEvent(new Event("change", { bubbles: true }));
            await Promise.resolve();
        });

        const firstError = "first.mov is too large. Maximum upload file size is 50 B, file size is 60 B.";
        const secondError = "second.dmg is too large. Maximum upload file size is 50 B, file size is 101 B.";
        expect(container.textContent).toContain("2 attachments couldn't be uploaded. Review the failed files below.");
        expect(container.textContent).toContain("first.mov");
        expect(container.textContent).toContain("second.dmg");
        expect(container.textContent?.match(/Too large/g)?.length).toBe(2);
        expect(container.textContent).not.toContain(firstError);
        expect(container.textContent).not.toContain(secondError);
        expect(hasAriaLabel(container, firstError)).toBe(true);
        expect(hasAriaLabel(container, secondError)).toBe(true);
        expect(mockUploadAttachmentFile).not.toHaveBeenCalled();
        expect(mockUploadAttachment).not.toHaveBeenCalled();
        expect(mockSendUploadedAttachment).not.toHaveBeenCalled();
    });

    it("allows staging and uploading when the homeserver upload limit cannot be checked and no cached limit exists", async () => {
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const uploaded = {
            filename: "photo.png",
            mime_type: "image/png",
            size: 5,
            source_json: null,
            url: "mxc://example.org/photo.png",
        };
        mockGetMediaUploadConfig.mockRejectedValue(new Error("config unavailable"));
        mockUploadAttachmentFile.mockResolvedValue(uploaded);
        try {
            await act(async () => {
                root.render(
                    createElement(Composer, {
                        roomId: "!room:example.com",
                        clientId: "client",
                        effectiveEmojiEntries: [],
                        emoticonMap: new Map(),
                        customGifResults: [],
                        replyingTo: null,
                        onClearReply: vi.fn(),
                        onScrollToBottom: vi.fn(),
                    }),
                );
            });

            const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement | null;
            expect(fileInput).not.toBeNull();
            if (!fileInput) throw new Error("file input not found");

            const file = new File(["hello"], "photo.png", { type: "image/png" });
            Object.defineProperty(fileInput, "files", {
                configurable: true,
                value: [file],
            });

            await act(async () => {
                fileInput.dispatchEvent(new Event("change", { bubbles: true }));
                await Promise.resolve();
            });

            expect(container.textContent).toContain("photo.png");
            expect(container.textContent).toContain("Ready to send");
            expect(container.querySelector('[aria-label="Retry photo.png"]')).toBeNull();

            const submitButton = container.querySelector('[data-testid="submit"]');
            await act(async () => {
                submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
                await Promise.resolve();
            });

            expect(mockUploadAttachmentFile).toHaveBeenCalledWith(
                "client",
                "!room:example.com",
                file,
                "photo.png",
                "image/png",
                expect.any(String),
            );
            expect(mockSendUploadedAttachment).toHaveBeenCalledWith(
                "client",
                "!room:example.com",
                uploaded,
                null,
            );
        } finally {
            warnSpy.mockRestore();
        }
    });

    it("surfaces non-retryable Too large and discards the grant when an uncached upload hits MatrixTooLarge", async () => {
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const pickUploadFiles = vi.fn().mockResolvedValue([
            {
                grantId: "grant-413",
                filename: "huge.bin",
                mimeType: "application/octet-stream",
                size: 256,
            },
        ]);
        const discardUploadFile = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(window, "electronAPI", {
            value: { pickUploadFiles, discardUploadFile },
            configurable: true,
            writable: true,
        });
        mockGetMediaUploadConfig.mockRejectedValue(new Error("config unavailable"));
        mockUploadAttachmentFile.mockRejectedValue(new CoreCommandError({
            kind: "MatrixApi",
            code: "MatrixTooLarge",
            message: "File exceeds homeserver maximum upload size",
            httpStatusCode: 413,
            matrixErrorCode: "M_TOO_LARGE",
            retryAfterMs: null,
        }));
        try {
            await act(async () => {
                root.render(
                    createElement(Composer, {
                        roomId: "!room:example.com",
                        clientId: "client",
                        effectiveEmojiEntries: [],
                        emoticonMap: new Map(),
                        customGifResults: [],
                        replyingTo: null,
                        onClearReply: vi.fn(),
                        onScrollToBottom: vi.fn(),
                    }),
                );
            });

            const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement | null;
            if (!fileInput) throw new Error("file input not found");

            await act(async () => {
                fileInput.click();
                await Promise.resolve();
                await Promise.resolve();
            });

            const submitButton = container.querySelector('[data-testid="submit"]');
            await act(async () => {
                submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
                await Promise.resolve();
            });

            expect(container.textContent).toContain("Too large");
            expect(container.textContent).toContain("File exceeds homeserver maximum upload size");
            expect(container.querySelector('[aria-label="Retry huge.bin"]')).toBeNull();
            expect(discardUploadFile).toHaveBeenCalledWith("grant-413");
            expect(mockSendUploadedAttachment).not.toHaveBeenCalled();
        } finally {
            Reflect.deleteProperty(window, "electronAPI");
            warnSpy.mockRestore();
            errorSpy.mockRestore();
        }
    });

    it("falls back to the client's cached upload limit when a subsequent config lookup fails", async () => {
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mockGetMediaUploadConfig
            .mockResolvedValueOnce({ maxUploadBytes: 50 })
            .mockRejectedValueOnce(new Error("config temporarily down"));
        try {
            await act(async () => {
                root.render(
                    createElement(Composer, {
                        roomId: "!room:example.com",
                        clientId: "client",
                        effectiveEmojiEntries: [],
                        emoticonMap: new Map(),
                        customGifResults: [],
                        replyingTo: null,
                        onClearReply: vi.fn(),
                        onScrollToBottom: vi.fn(),
                    }),
                );
            });

            const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement | null;
            if (!fileInput) throw new Error("file input not found");

            const okFile = new File(["small"], "small.txt", { type: "text/plain" });
            Object.defineProperty(fileInput, "files", { configurable: true, value: [okFile] });
            await act(async () => {
                fileInput.dispatchEvent(new Event("change", { bubbles: true }));
                await Promise.resolve();
            });
            expect(container.textContent).toContain("Ready to send");

            const bigFile = new File(["x".repeat(80)], "cached-too-large.bin", {
                type: "application/octet-stream",
            });
            Object.defineProperty(fileInput, "files", { configurable: true, value: [bigFile] });
            await act(async () => {
                fileInput.dispatchEvent(new Event("change", { bubbles: true }));
                await Promise.resolve();
            });

            expect(container.textContent).toContain("cached-too-large.bin");
            expect(container.textContent).toContain("Too large");
            expect(container.querySelector('[aria-label="Retry cached-too-large.bin"]')).toBeNull();
            expect(mockUploadAttachmentFile).not.toHaveBeenCalled();
            expect(mockUploadAttachment).not.toHaveBeenCalled();
        } finally {
            warnSpy.mockRestore();
        }
    });
});
