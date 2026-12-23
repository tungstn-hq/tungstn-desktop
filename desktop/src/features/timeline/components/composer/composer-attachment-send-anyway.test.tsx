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
    mockKickRoomUser,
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
});
