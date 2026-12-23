// @vitest-environment happy-dom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    cleanupComposerTestDom,
    Composer,
    type ComposerTestDom,
    mockSendUploadedAttachment,
    mockUploadAttachment,
    setupComposerTestDom,
} from "./composer-test-harness";

const uploadedAttachment = (filename: string, size: number) => ({
    filename,
    mime_type: "text/plain",
    size,
    source_json: null,
    url: `mxc://example.org/${filename}`,
});

async function selectAttachments(container: HTMLElement, files: File[]) {
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement | null;
    expect(fileInput).not.toBeNull();
    if (!fileInput) throw new Error("file input not found");

    Object.defineProperty(fileInput, "files", {
        configurable: true,
        value: files,
    });

    await act(async () => {
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
    });
}

async function submit(container: HTMLElement) {
    const submitButton = container.querySelector('[data-testid="submit"]');
    expect(submitButton).not.toBeNull();

    await act(async () => {
        submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
    });
}

describe("Composer partial attachment sends", () => {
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

    it("retries only unsent uploaded attachments after a partial batch failure", async () => {
        const onClearReply = vi.fn();
        const onMessageSent = vi.fn();
        await act(async () => {
            root.render(
                createElement(Composer, {
                    roomId: "!room:example.com",
                    clientId: "client",
                    effectiveEmojiEntries: [],
                    emoticonMap: new Map(),
                    customGifResults: [],
                    replyingTo: null,
                    onClearReply,
                    onMessageSent,
                    onScrollToBottom: vi.fn(),
                }),
            );
        });

        const files = [
            new File(["one"], "one.txt", { type: "text/plain" }),
            new File(["second"], "two.txt", { type: "text/plain" }),
            new File(["third-file"], "three.txt", { type: "text/plain" }),
        ];
        await selectAttachments(container, files);

        expect(mockUploadAttachment).not.toHaveBeenCalled();
        expect(container.textContent).toContain("one.txt");
        expect(container.textContent).toContain("two.txt");
        expect(container.textContent).toContain("three.txt");

        mockSendUploadedAttachment
            .mockResolvedValueOnce("$one:example.com")
            .mockRejectedValueOnce(new Error("send failed"))
            .mockResolvedValueOnce("$two:example.com")
            .mockResolvedValueOnce("$three:example.com");

        await submit(container);

        expect(mockUploadAttachment).toHaveBeenCalledTimes(3);
        expect(mockSendUploadedAttachment).toHaveBeenCalledTimes(2);
        expect(mockSendUploadedAttachment).toHaveBeenNthCalledWith(
            1,
            "client",
            "!room:example.com",
            uploadedAttachment("one.txt", 3),
            null,
        );
        expect(mockSendUploadedAttachment).toHaveBeenNthCalledWith(
            2,
            "client",
            "!room:example.com",
            uploadedAttachment("two.txt", 6),
            null,
        );
        expect(container.textContent).not.toContain("one.txt");
        expect(container.textContent).toContain("two.txt");
        expect(container.textContent).toContain("three.txt");
        expect(container.textContent).toContain("Failed to send attachment.");
        expect(onClearReply).not.toHaveBeenCalled();
        expect(onMessageSent).toHaveBeenCalledTimes(1);

        await submit(container);

        expect(mockSendUploadedAttachment).toHaveBeenCalledTimes(4);
        expect(mockSendUploadedAttachment).toHaveBeenNthCalledWith(
            3,
            "client",
            "!room:example.com",
            uploadedAttachment("two.txt", 6),
            null,
        );
        expect(mockSendUploadedAttachment).toHaveBeenNthCalledWith(
            4,
            "client",
            "!room:example.com",
            uploadedAttachment("three.txt", 10),
            null,
        );
        expect(mockUploadAttachment).toHaveBeenCalledTimes(3);
        expect(container.textContent).not.toContain("one.txt");
        expect(container.textContent).not.toContain("two.txt");
        expect(container.textContent).not.toContain("three.txt");
        expect(container.textContent).not.toContain("Failed to send attachment.");
        expect(onClearReply).toHaveBeenCalledTimes(1);
        expect(onMessageSent).toHaveBeenCalledTimes(3);
    });
});
