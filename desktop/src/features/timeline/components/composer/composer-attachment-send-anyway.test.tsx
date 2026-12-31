// @vitest-environment happy-dom
import { act, createElement, createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreCommandError } from "@/core/bridge/common";
import type { CommandErrorCode } from "@/generated/bindings";
import {
    cleanupComposerTestDom,
    Composer,
    type ComposerHandle,
    type ComposerTestDom,
    mockCancelAttachmentUpload,
    mockKickRoomUser,
    mockPrepareAttachmentFile,
    mockSendUploadedAttachment,
    mockUploadAttachment,
    setupComposerTestDom,
} from "./composer-test-harness";

function commandError(code: CommandErrorCode, message = "Failed"): CoreCommandError {
    return new CoreCommandError({
        kind: "Other",
        code,
        message,
        httpStatusCode: null,
        matrixErrorCode: null,
        retryAfterMs: null,
    });
}

describe("Composer image metadata Send anyway flow", () => {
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

    function findButtons(text: string): HTMLButtonElement[] {
        return Array.from(container.querySelectorAll("button")).filter((button) =>
            button.textContent?.includes(text),
        );
    }

    async function submitComposer() {
        const submitButton = container.querySelector('[data-testid="submit"]');
        expect(submitButton).not.toBeNull();
        await act(async () => {
            submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            await Promise.resolve();
        });
    }

    it("offers Send anyway when image metadata removal fails on send and completes sending when chosen", async () => {
        const composerRef = createRef<ComposerHandle>();
        await act(async () => {
            root.render(
                createElement(Composer, {
                    ref: composerRef,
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

        mockUploadAttachment
            .mockRejectedValueOnce(commandError("ImagePreparationFailed"))
            .mockResolvedValueOnce({
                filename: "photo.jpg",
                mime_type: "image/jpeg",
                size: 5,
                source_json: null,
                url: "mxc://example.org/photo.jpg",
                metadata_removal: null,
            });

        const file = new File(["hello"], "photo.jpg", { type: "image/jpeg" });
        await act(async () => {
            composerRef.current?.addAttachmentFiles([file]);
        });
        expect(mockUploadAttachment).not.toHaveBeenCalled();

        await submitComposer();

        const alert = container.querySelector('[role="alert"]');
        expect(alert?.textContent).toContain("Image metadata could not be removed.");
        const alertSendAnyway = alert?.querySelector("button");
        expect(alertSendAnyway?.textContent).toContain("Send anyway");
        expect(findButtons("Send anyway").length).toBeGreaterThanOrEqual(2);
        expect(mockSendUploadedAttachment).not.toHaveBeenCalled();

        await act(async () => {
            alertSendAnyway?.click();
            await Promise.resolve();
        });

        expect(mockUploadAttachment).toHaveBeenNthCalledWith(
            2,
            "client",
            "!room:example.com",
            "photo.jpg",
            "image/jpeg",
            "aGVsbG8=",
            expect.any(String),
            undefined,
            { skipMetadataStripping: true },
        );
        expect(mockSendUploadedAttachment).toHaveBeenCalledTimes(1);
        expect(container.querySelector('[role="alert"]')).toBeNull();
        expect(container.textContent).not.toContain("photo.jpg");
    });

    it("shows Metadata not removed without auto-sending when another attachment still has an error", async () => {
        const composerRef = createRef<ComposerHandle>();
        await act(async () => {
            root.render(
                createElement(Composer, {
                    ref: composerRef,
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

        mockUploadAttachment
            .mockRejectedValueOnce(commandError("ImagePreparationFailed"))
            .mockRejectedValueOnce(new Error("network error"))
            .mockResolvedValueOnce({
                filename: "photo.jpg",
                mime_type: "image/jpeg",
                size: 5,
                source_json: null,
                url: "mxc://example.org/photo.jpg",
                metadata_removal: null,
            });

        await act(async () => {
            composerRef.current?.addAttachmentFiles([
                new File(["hello"], "photo.jpg", { type: "image/jpeg" }),
                new File(["other"], "other.bin", { type: "application/octet-stream" }),
            ]);
        });
        await submitComposer();

        const cardSendAnyway = container.querySelector('[aria-label="Send photo.jpg anyway without removing metadata"]') as HTMLButtonElement | null;
        expect(cardSendAnyway).not.toBeNull();
        await act(async () => {
            cardSendAnyway?.click();
            await Promise.resolve();
        });

        expect(mockSendUploadedAttachment).not.toHaveBeenCalled();
        expect(container.textContent).toContain("Ready");
        expect(container.textContent).toContain("Metadata not removed");
    });

    it("does not offer Send anyway on non-metadata upload failures", async () => {
        const composerRef = createRef<ComposerHandle>();
        await act(async () => {
            root.render(
                createElement(Composer, {
                    ref: composerRef,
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

        mockUploadAttachment.mockRejectedValueOnce(commandError("MatrixTooLarge", "Server limit"));

        const file = new File(["hello"], "photo.jpg", { type: "image/jpeg" });
        await act(async () => {
            composerRef.current?.addAttachmentFiles([file]);
        });
        await submitComposer();

        expect(container.querySelector('[role="alert"]')?.textContent).toContain("Server limit");
        expect(findButtons("Send anyway")).toHaveLength(0);
    });

    it("does not leak an executable /kick slash command as an image caption when clicking Send anyway", async () => {
        const composerRef = createRef<ComposerHandle>();
        await act(async () => {
            root.render(
                createElement(Composer, {
                    ref: composerRef,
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

        mockUploadAttachment
            .mockRejectedValueOnce(commandError("ImagePreparationFailed"))
            .mockResolvedValueOnce({
                filename: "photo.jpg",
                mime_type: "image/jpeg",
                size: 5,
                source_json: null,
                url: "mxc://example.org/photo.jpg",
                metadata_removal: null,
            });

        const file = new File(["hello"], "photo.jpg", { type: "image/jpeg" });
        await act(async () => {
            composerRef.current?.addAttachmentFiles([file]);
        });
        await submitComposer();
        const alertSendAnyway = container.querySelector('[role="alert"] button') as HTMLButtonElement | null;
        expect(alertSendAnyway?.textContent).toContain("Send anyway");
        expect(findButtons("Send anyway").length).toBeGreaterThanOrEqual(2);

        await act(async () => {
            const editor = container.querySelector<HTMLElement>('[data-testid="mock-editor"]')!;
            editor.textContent = "/kick @bimmy:matrix.bimmy.org spamming";
            editor.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(container.textContent).toContain("/kick");

        await act(async () => {
            alertSendAnyway?.click();
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(mockSendUploadedAttachment).toHaveBeenCalledTimes(1);
        expect(mockSendUploadedAttachment).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            expect.objectContaining({ filename: "photo.jpg" }),
            null,
        );
        expect(mockKickRoomUser).not.toHaveBeenCalled();
        expect(container.textContent).toContain("/kick");
    });

    it("strips image metadata locally on select so the user can review it before sending", async () => {
        const composerRef = createRef<ComposerHandle>();
        await act(async () => {
            root.render(
                createElement(Composer, {
                    ref: composerRef,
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

        mockPrepareAttachmentFile.mockResolvedValueOnce({
            mime_type: "image/jpeg",
            size: 4,
            metadata_removal: {
                removed_count: 2,
                details: "Exif.GPSInfo.GPSLatitude: 52 deg",
                truncated: false,
                retained_count: 1,
                retained_details: "JPEG.ICC_PROFILE (1/1): 536 bytes (hex)",
                retained_truncated: false,
            },
        });

        const file = new File(["hello"], "photo.jpg", { type: "image/jpeg" });
        await act(async () => {
            composerRef.current?.addAttachmentFiles([file]);
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(mockPrepareAttachmentFile).toHaveBeenCalledTimes(1);
        expect(mockUploadAttachment).not.toHaveBeenCalled();
        expect(mockSendUploadedAttachment).not.toHaveBeenCalled();
        expect(container.textContent).toContain("Review before sending");
        expect(container.textContent).toContain("Review metadata");

        await submitComposer();
        expect(mockUploadAttachment).toHaveBeenCalledTimes(1);
        expect(mockSendUploadedAttachment).toHaveBeenCalledTimes(1);
    });

    it("handles pre-send prepare failures with local Retry and non-auto-sending Send anyway", async () => {
        const composerRef = createRef<ComposerHandle>();
        await act(async () => {
            root.render(
                createElement(Composer, {
                    ref: composerRef,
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

        mockPrepareAttachmentFile
            .mockRejectedValueOnce(commandError("ImageUnsupported"))
            .mockRejectedValueOnce(commandError("ImageUnsupported"));

        const file = new File(["hello"], "photo.jpg", { type: "image/jpeg" });
        await act(async () => {
            composerRef.current?.addAttachmentFiles([file]);
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(mockPrepareAttachmentFile).toHaveBeenCalledTimes(1);
        expect(mockUploadAttachment).not.toHaveBeenCalled();
        expect(container.querySelector('[role="alert"]')?.textContent).toContain(
            "This image format or variant cannot have its metadata removed yet.",
        );

        // Retry re-runs local preparation without uploading to Matrix.
        const retryButton = container.querySelector('[aria-label="Retry photo.jpg"]') as HTMLButtonElement | null;
        expect(retryButton).not.toBeNull();
        await act(async () => {
            retryButton?.click();
            await Promise.resolve();
            await Promise.resolve();
        });
        expect(mockPrepareAttachmentFile).toHaveBeenCalledTimes(2);
        expect(mockUploadAttachment).not.toHaveBeenCalled();

        // Send anyway marks the attachment to skip stripping without auto-sending yet.
        const cardSendAnyway = container.querySelector(
            '[aria-label="Send photo.jpg anyway without removing metadata"]',
        ) as HTMLButtonElement | null;
        expect(cardSendAnyway).not.toBeNull();
        await act(async () => {
            cardSendAnyway?.click();
            await Promise.resolve();
        });
        expect(mockUploadAttachment).not.toHaveBeenCalled();
        expect(mockSendUploadedAttachment).not.toHaveBeenCalled();
        expect(container.querySelector('[role="alert"]')).toBeNull();
        expect(container.textContent).toContain("Metadata not removed");

        // Pressing Send uploads with skipMetadataStripping: true.
        await submitComposer();
        expect(mockUploadAttachment).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            "photo.jpg",
            "image/jpeg",
            "aGVsbG8=",
            expect.any(String),
            undefined,
            { skipMetadataStripping: true },
        );
        expect(mockSendUploadedAttachment).toHaveBeenCalledTimes(1);
    });

    it("cancels an in-flight local preparation when the pending attachment is removed", async () => {
        const composerRef = createRef<ComposerHandle>();
        await act(async () => {
            root.render(
                createElement(Composer, {
                    ref: composerRef,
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

        mockPrepareAttachmentFile.mockImplementationOnce(() => new Promise(() => {}));
        const file = new File(["hello"], "slow.jpg", { type: "image/jpeg" });
        await act(async () => {
            composerRef.current?.addAttachmentFiles([file]);
            await Promise.resolve();
        });
        expect(container.textContent).toContain("Preparing...");

        const removeButton = container.querySelector('[aria-label="Remove slow.jpg"]') as HTMLButtonElement | null;
        expect(removeButton?.disabled).toBe(false);
        await act(async () => {
            removeButton?.click();
            await Promise.resolve();
        });

        expect(mockCancelAttachmentUpload).toHaveBeenCalledOnce();
        expect(container.textContent).not.toContain("slow.jpg");
    });

    it("does not let a late local preparation race overwrite an in-flight submit", async () => {
        const composerRef = createRef<ComposerHandle>();
        await act(async () => {
            root.render(
                createElement(Composer, {
                    ref: composerRef,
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

        let resolveSlice!: (buffer: ArrayBuffer) => void;
        const mimeLessJpeg = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], "mystery.bin", { type: "" });
        const origSlice = mimeLessJpeg.slice.bind(mimeLessJpeg);
        vi.spyOn(mimeLessJpeg, "slice").mockImplementation((start, end, type) => {
            const blob = origSlice(start, end, type);
            Object.defineProperty(blob, "arrayBuffer", {
                value: () => new Promise<ArrayBuffer>((resolve) => { resolveSlice = resolve; }),
            });
            return blob;
        });

        await act(async () => {
            composerRef.current?.addAttachmentFiles([mimeLessJpeg]);
            await Promise.resolve();
        });

        // Submit before async magic-byte sniffing resolves.
        await submitComposer();
        await act(async () => {
            resolveSlice(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]).buffer);
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(mockPrepareAttachmentFile).not.toHaveBeenCalled();
        expect(mockUploadAttachment).toHaveBeenCalledTimes(1);
        expect(mockSendUploadedAttachment).toHaveBeenCalledTimes(1);
    });

    it("bounds concurrent local preparations to two jobs when many images are selected", async () => {
        const composerRef = createRef<ComposerHandle>();
        await act(async () => {
            root.render(
                createElement(Composer, {
                    ref: composerRef,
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

        let active = 0;
        let peakActive = 0;
        const resolvers: Array<() => void> = [];
        mockPrepareAttachmentFile.mockImplementation(() => {
            active += 1;
            peakActive = Math.max(peakActive, active);
            return new Promise((resolve) => {
                resolvers.push(() => {
                    active -= 1;
                    resolve({
                        mime_type: "image/jpeg",
                        size: 5,
                        metadata_removal: {
                            removed_count: 1,
                            details: "Exif.Image.Make: Test",
                            truncated: false,
                            retained_count: 0,
                            retained_details: "",
                            retained_truncated: false,
                        },
                    });
                });
            });
        });

        const files = Array.from({ length: 6 }, (_, i) => new File(["hello"], `img-${i}.jpg`, { type: "image/jpeg" }));
        await act(async () => {
            composerRef.current?.addAttachmentFiles(files);
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(peakActive).toBe(2);
        expect(mockPrepareAttachmentFile).toHaveBeenCalledTimes(2);

        while (resolvers.length > 0) {
            const next = resolvers.shift()!;
            await act(async () => {
                next();
                await Promise.resolve();
                await Promise.resolve();
            });
        }

        expect(peakActive).toBe(2);
        expect(mockPrepareAttachmentFile).toHaveBeenCalledTimes(6);
        expect(container.textContent).toContain("Review before sending");
    });
});
