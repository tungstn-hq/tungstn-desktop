// @vitest-environment happy-dom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    cleanupComposerTestDom,
    Composer,
    type ComposerTestDom,
    mockGetMediaUploadConfig,
    mockUploadAttachment,
    setupComposerTestDom,
} from "./composer-test-harness";

interface ComposerIdentity {
    clientId: string;
    roomId: string;
}

interface UploadedAttachment {
    filename: string;
    mime_type: string;
    size: number;
    source_json: null;
    url: string;
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((innerResolve) => {
        resolve = innerResolve;
    });
    return { promise, resolve };
}

async function renderComposer(root: ComposerTestDom["root"], identity: ComposerIdentity) {
    await act(async () => {
        root.render(
            createElement(Composer, {
                roomId: identity.roomId,
                clientId: identity.clientId,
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
        await Promise.resolve();
    });
}

async function submitComposer(container: HTMLElement) {
    const submitButton = container.querySelector('[data-testid="submit"]');
    expect(submitButton).not.toBeNull();
    await act(async () => {
        submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
    });
}

describe("Composer stale attachment uploads", () => {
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

    it("does not reuse an upload limit resolved for a stale client", async () => {
        const staleConfig = deferred<{ maxUploadBytes: number }>();
        mockGetMediaUploadConfig.mockImplementationOnce(() => staleConfig.promise);

        await renderComposer(root, { clientId: "client-a", roomId: "!room:example.com" });
        await selectAttachment(
            container,
            new File(["stale"], "stale-client.txt", { type: "text/plain" }),
        );

        await renderComposer(root, { clientId: "client-b", roomId: "!room:example.com" });
        await act(async () => {
            staleConfig.resolve({ maxUploadBytes: 1 });
            await staleConfig.promise;
            await Promise.resolve();
        });

        expect(container.textContent).not.toContain("stale-client.txt");
        expect(mockUploadAttachment).not.toHaveBeenCalled();

        await selectAttachment(
            container,
            new File(["current"], "current-client.txt", { type: "text/plain" }),
        );

        expect(mockGetMediaUploadConfig).toHaveBeenNthCalledWith(1, "client-a");
        expect(mockGetMediaUploadConfig).toHaveBeenNthCalledWith(2, "client-b");
        expect(container.textContent).toContain("current-client.txt");
        expect(container.textContent).toContain("Ready to send");
        expect(container.textContent).not.toContain("Too large");
        expect(mockUploadAttachment).not.toHaveBeenCalled();

        await submitComposer(container);
        expect(mockUploadAttachment).toHaveBeenCalledWith(
            "client-b",
            "!room:example.com",
            "current-client.txt",
            "text/plain",
            btoa("current"),
            expect.any(String),
        );
    });

    it("ignores an upload completion from the previous room", async () => {
        const staleUpload = deferred<UploadedAttachment>();
        mockUploadAttachment.mockImplementationOnce(() => staleUpload.promise);

        await renderComposer(root, { clientId: "client", roomId: "!room-a:example.com" });
        await selectAttachment(
            container,
            new File(["stale"], "stale-room.txt", { type: "text/plain" }),
        );
        expect(container.textContent).toContain("stale-room.txt");
        expect(container.textContent).toContain("Ready to send");

        await submitComposer(container);
        expect(container.textContent).toContain("Uploading");

        await renderComposer(root, { clientId: "client", roomId: "!room-b:example.com" });
        expect(container.textContent).not.toContain("stale-room.txt");

        await act(async () => {
            staleUpload.resolve({
                filename: "stale-room.txt",
                mime_type: "text/plain",
                size: 5,
                source_json: null,
                url: "mxc://example.org/stale-room.txt",
            });
            await staleUpload.promise;
            await Promise.resolve();
        });

        expect(container.textContent).not.toContain("stale-room.txt");
        await selectAttachment(
            container,
            new File(["current"], "current-room.txt", { type: "text/plain" }),
        );
        expect(container.textContent).toContain("current-room.txt");
        expect(container.textContent).toContain("Ready to send");

        await submitComposer(container);
        expect(mockUploadAttachment).toHaveBeenCalledTimes(2);
        expect(mockUploadAttachment).toHaveBeenNthCalledWith(
            2,
            "client",
            "!room-b:example.com",
            "current-room.txt",
            "text/plain",
            btoa("current"),
            expect.any(String),
        );
    });

    it("does not leak client-a's cached upload limit to client-b when client-b's config fetch fails", async () => {
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mockGetMediaUploadConfig.mockImplementation((clientId: string) => {
            if (clientId === "client-a") {
                return Promise.resolve({ maxUploadBytes: 2 });
            }
            return Promise.reject(new Error("client-b config unavailable"));
        });

        try {
            await renderComposer(root, { clientId: "client-a", roomId: "!room:example.com" });
            await selectAttachment(
                container,
                new File(["a"], "tiny.txt", { type: "text/plain" }),
            );

            await renderComposer(root, { clientId: "client-b", roomId: "!room:example.com" });
            await selectAttachment(
                container,
                new File(["hello from client b"], "client-b.txt", { type: "text/plain" }),
            );

            expect(container.textContent).toContain("client-b.txt");
            expect(container.textContent).toContain("Ready to send");
            expect(container.textContent).not.toContain("Too large");

            await submitComposer(container);
            expect(mockUploadAttachment).toHaveBeenCalledWith(
                "client-b",
                "!room:example.com",
                "client-b.txt",
                "text/plain",
                btoa("hello from client b"),
                expect.any(String),
            );
        } finally {
            warnSpy.mockRestore();
        }
    });
});
