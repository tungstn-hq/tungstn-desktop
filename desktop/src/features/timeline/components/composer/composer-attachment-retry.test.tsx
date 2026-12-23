// @vitest-environment happy-dom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreCommandError } from "@/core/bridge/common";
import {
    cleanupComposerTestDom,
    Composer,
    type ComposerTestDom,
    mockSendUploadedAttachment,
    mockUploadAttachment,
    setupComposerTestDom,
} from "./composer-test-harness";

function matrixTooLargeError(message = "The provided media is too large to upload."): CoreCommandError {
    return new CoreCommandError({
        kind: "MatrixApi",
        code: "MatrixTooLarge",
        matrixErrorCode: "M_TOO_LARGE",
        httpStatusCode: 413,
        message,
    });
}

async function renderComposer(root: ComposerTestDom["root"]) {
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
}

async function selectAttachment(container: HTMLElement, file: File) {
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement | null;
    expect(fileInput).not.toBeNull();
    if (!fileInput) throw new Error("file input not found");

    Object.defineProperty(fileInput, "files", {
        configurable: true,
        value: [file],
    });

    await act(async () => {
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        await Promise.resolve();
    });
}

async function submitComposer(container: HTMLElement) {
    const submitButton = container.querySelector('[data-testid="submit"]');
    expect(submitButton).not.toBeNull();
    await act(async () => {
        submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await Promise.resolve();
    });
}

describe("Composer attachment retry controls", () => {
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

    it("does not show retry for server-rejected oversized uploads", async () => {
        mockUploadAttachment.mockRejectedValue(matrixTooLargeError());
        await renderComposer(root);
        await selectAttachment(container, new File(["large"], "large.mov", { type: "video/quicktime" }));
        expect(mockUploadAttachment).not.toHaveBeenCalled();

        await submitComposer(container);

        expect(container.textContent).toContain("large.mov");
        expect(container.textContent).toContain("Too large");
        expect(container.querySelector('[aria-label="Retry large.mov"]')).toBeNull();
    });

    it("keeps retry visible for transient upload failures", async () => {
        mockUploadAttachment.mockRejectedValue(new Error("network unavailable"));
        await renderComposer(root);
        await selectAttachment(container, new File(["hello"], "retryable.txt", { type: "text/plain" }));
        expect(mockUploadAttachment).not.toHaveBeenCalled();

        await submitComposer(container);

        expect(container.textContent).toContain("retryable.txt");
        expect(container.textContent).toContain("Upload failed");
        expect(container.querySelector('[aria-label="Retry retryable.txt"]')).not.toBeNull();
    });

    it("reuploads only the failed attachment when retry is selected", async () => {
        mockUploadAttachment.mockRejectedValueOnce(new Error("network unavailable"));
        await renderComposer(root);
        await selectAttachment(
            container,
            new File(["retry me"], "retryable.txt", { type: "text/plain" }),
        );
        await selectAttachment(
            container,
            new File(["already ready"], "ready.txt", { type: "text/plain" }),
        );
        expect(mockUploadAttachment).not.toHaveBeenCalled();

        await submitComposer(container);

        const retryButton = container.querySelector('[aria-label="Retry retryable.txt"]');
        expect(retryButton).not.toBeNull();
        expect(mockUploadAttachment).toHaveBeenCalledTimes(2);
        expect(mockSendUploadedAttachment).not.toHaveBeenCalled();

        await act(async () => {
            retryButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(mockUploadAttachment).toHaveBeenCalledTimes(3);
        expect(mockUploadAttachment).toHaveBeenNthCalledWith(
            2,
            "client",
            "!room:example.com",
            "ready.txt",
            "text/plain",
            btoa("already ready"),
            expect.any(String),
        );
        expect(mockUploadAttachment).toHaveBeenNthCalledWith(
            3,
            "client",
            "!room:example.com",
            "retryable.txt",
            "text/plain",
            btoa("retry me"),
            expect.any(String),
        );
        expect(container.textContent).toContain("retryable.txt");
        expect(container.textContent).toContain("ready.txt");
        expect(container.textContent).not.toContain("Upload failed");
        expect(container.querySelector('[aria-label="Retry retryable.txt"]')).toBeNull();
        expect(mockSendUploadedAttachment).not.toHaveBeenCalled();

        await submitComposer(container);
        expect(mockUploadAttachment).toHaveBeenCalledTimes(3);
        expect(mockSendUploadedAttachment).toHaveBeenCalledTimes(2);
    });
});
