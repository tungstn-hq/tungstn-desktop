// @vitest-environment happy-dom
import { act, createElement, createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    cleanupComposerTestDom,
    Composer,
    type ComposerHandle,
    type ComposerTestDom,
    mockCancelAttachmentUpload,
    mockSendMessage,
    mockSendUploadedAttachment,
    mockUploadAttachment,
    mockUploadAttachmentFile,
    setupComposerTestDom,
    textTimelineEvent,
} from "./composer-test-harness";

const uploadedAttachment = (filename: string, mimeType: string, size: number) =>
    ({ filename, mime_type: mimeType, size, source_json: null, url: `mxc://example.org/${filename}` });

describe("Composer attachment flow", () => {
    let container: HTMLDivElement;
    let root: ComposerTestDom["root"];
    let createObjectUrlSpy: ComposerTestDom["createObjectUrlSpy"];
    let revokeObjectUrlSpy: ComposerTestDom["revokeObjectUrlSpy"];
    let testDom: ComposerTestDom;

    beforeEach(() => {
        testDom = setupComposerTestDom();
        container = testDom.container;
        root = testDom.root;
        createObjectUrlSpy = testDom.createObjectUrlSpy;
        revokeObjectUrlSpy = testDom.revokeObjectUrlSpy;
    });

    afterEach(async () => {
        await cleanupComposerTestDom(testDom);
    });

    it("stages a selected attachment from the native upload input before sending", async () => {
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

        const fileInput = container.querySelector('input[type="file"][aria-label="Upload file or image"]') as HTMLInputElement | null;
        const uploadLabel = container.querySelector('label[aria-label="Upload file or image"]') as HTMLLabelElement | null;
        expect(fileInput).not.toBeNull();
        expect(uploadLabel).not.toBeNull();
        if (!fileInput) throw new Error("file input not found");
        expect(fileInput.className).toContain("sr-only");
        expect(uploadLabel?.htmlFor).toBe(fileInput.id);

        await act(async () => {
            uploadLabel?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        const file = new File(["hello"], "photo.png", { type: "image/png" });
        Object.defineProperty(fileInput, "files", {
            configurable: true,
            value: [file],
        });

        await act(async () => {
            fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        });

        expect(container.textContent).toContain("photo.png");
        expect(container.textContent).toContain("Ready to send");
        expect(mockUploadAttachment).not.toHaveBeenCalled();
        expect(mockSendUploadedAttachment).not.toHaveBeenCalled();

        const submitButton = container.querySelector('[data-testid="submit"]');
        expect(submitButton).not.toBeNull();
        await act(async () => {
            submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(mockUploadAttachment).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            "photo.png",
            "image/png",
            "aGVsbG8=",
            expect.any(String),
        );
        expect(mockSendUploadedAttachment).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            uploadedAttachment("photo.png", "image/png", 5),
            null,
        );
        expect(container.textContent).not.toContain("photo.png");
    });

    it("stages pasted attachment files from the composer editor before sending", async () => {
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

        const pasteAttachmentButton = container.querySelector('[data-testid="paste-attachment"]');
        expect(pasteAttachmentButton).not.toBeNull();

        await act(async () => {
            pasteAttachmentButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(container.textContent).toContain("pasted.png");
        expect(mockUploadAttachment).not.toHaveBeenCalled();
        expect(mockSendUploadedAttachment).not.toHaveBeenCalled();

        const submitButton = container.querySelector('[data-testid="submit"]');
        expect(submitButton).not.toBeNull();
        await act(async () => {
            submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(mockUploadAttachment).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            "pasted.png",
            "image/png",
            "cGFzdGVk",
            expect.any(String),
        );
        expect(mockSendUploadedAttachment).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            uploadedAttachment("pasted.png", "image/png", 6),
            null,
        );
    });

    it("sends one captioned attachment message when replying with one attachment and composer text", async () => {
        const onClearReply = vi.fn();
        await act(async () => {
            root.render(
                createElement(Composer, {
                    roomId: "!room:example.com",
                    clientId: "client",
                    effectiveEmojiEntries: [],
                    emoticonMap: new Map(),
                    customGifResults: [],
                    replyingTo: textTimelineEvent({ remote_event_id: "$reply:example.com" }),
                    onClearReply,
                    onScrollToBottom: vi.fn(),
                }),
            );
        });

        const typeButton = container.querySelector('[data-testid="type-message"]');
        const pasteAttachmentButton = container.querySelector('[data-testid="paste-attachment"]');
        const submitButton = container.querySelector('[data-testid="submit"]');
        expect(typeButton).not.toBeNull();
        expect(pasteAttachmentButton).not.toBeNull();
        expect(submitButton).not.toBeNull();

        await act(async () => {
            typeButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        await act(async () => {
            pasteAttachmentButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        await act(async () => {
            submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(mockSendMessage).not.toHaveBeenCalled();
        expect(mockSendUploadedAttachment).toHaveBeenCalledTimes(1);
        expect(mockSendUploadedAttachment).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            uploadedAttachment("pasted.png", "image/png", 6),
            "$reply:example.com",
            {
                caption: "hello",
                formattedCaption: null,
                mentionedUserIds: [],
            },
        );
        expect(onClearReply).toHaveBeenCalledTimes(1);
    });

    it("stages attachment files from the composer handle before sending", async () => {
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

        const file = new File(["dropped"], "dropped.txt", { type: "text/plain" });
        await act(async () => {
            composerRef.current?.addAttachmentFiles([file]);
        });

        expect(container.textContent).toContain("dropped.txt");
        expect(mockUploadAttachment).not.toHaveBeenCalled();
        expect(mockSendUploadedAttachment).not.toHaveBeenCalled();

        const submitButton = container.querySelector('[data-testid="submit"]');
        expect(submitButton).not.toBeNull();
        await act(async () => {
            submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(mockUploadAttachment).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            "dropped.txt",
            "text/plain",
            "ZHJvcHBlZA==",
            expect.any(String),
        );
        expect(mockSendUploadedAttachment).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            uploadedAttachment("dropped.txt", "text/plain", 7),
            null,
        );
    });

    it("does not render unsupported image MIME types as pending image previews", async () => {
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

        const file = new File(["icns"], "icon.icns", { type: "image/icns" });
        Object.defineProperty(fileInput, "files", {
            configurable: true,
            value: [file],
        });

        await act(async () => {
            fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        });

        expect(container.textContent).toContain("icon.icns");
        expect(container.querySelector("img")).toBeNull();
        expect(createObjectUrlSpy).not.toHaveBeenCalled();
    });

    it("uses an audio icon for staged audio attachments", async () => {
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

        const file = new File(["audio"], "voice-note.mp3", { type: "audio/mpeg" });
        Object.defineProperty(fileInput, "files", {
            configurable: true,
            value: [file],
        });

        await act(async () => {
            fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        });

        expect(container.textContent).toContain("voice-note.mp3");
        expect(container.querySelector("img")).toBeNull();
        expect(container.querySelector(".lucide-audio-lines")).not.toBeNull();
        expect(createObjectUrlSpy).not.toHaveBeenCalled();
    });

    it("uploads tracker modules with a tracker audio MIME type", async () => {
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

        const file = new File(["module"], "map-theme.umx");
        Object.defineProperty(fileInput, "files", {
            configurable: true,
            value: [file],
        });

        await act(async () => {
            fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        });

        expect(container.textContent).toContain("map-theme.umx");
        expect(container.querySelector("img")).toBeNull();
        expect(container.querySelector(".lucide-audio-lines")).not.toBeNull();
        expect(createObjectUrlSpy).not.toHaveBeenCalled();
        expect(mockUploadAttachment).not.toHaveBeenCalled();

        const submitButton = container.querySelector('[data-testid="submit"]');
        expect(submitButton).not.toBeNull();
        await act(async () => {
            submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(mockUploadAttachment).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            "map-theme.umx",
            "audio/x-tracker",
            "bW9kdWxl",
            expect.any(String),
        );
        expect(mockSendUploadedAttachment).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            uploadedAttachment("map-theme.umx", "audio/x-tracker", 6),
            null,
        );
    });

    it("falls back to a file card when a pending image preview cannot decode", async () => {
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

        const file = new File(["png"], "photo.png", { type: "image/png" });
        Object.defineProperty(fileInput, "files", {
            configurable: true,
            value: [file],
        });

        await act(async () => {
            fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        });

        const preview = container.querySelector("img");
        expect(preview).not.toBeNull();

        await act(async () => {
            preview?.dispatchEvent(new Event("error"));
        });

        expect(container.textContent).toContain("photo.png");
        expect(container.querySelector("img")).toBeNull();
        expect(revokeObjectUrlSpy).toHaveBeenCalledWith("blob:photo.png");
    });

    it("removes a staged attachment before sending", async () => {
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

        const pasteAttachmentButton = container.querySelector('[data-testid="paste-attachment"]');
        await act(async () => {
            pasteAttachmentButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(container.textContent).toContain("pasted.png");

        const removeButton = container.querySelector('button[aria-label="Remove pasted.png"]');
        expect(removeButton).not.toBeNull();
        await act(async () => {
            removeButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(container.textContent).not.toContain("pasted.png");

        const submitButton = container.querySelector('[data-testid="submit"]');
        await act(async () => {
            submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(mockSendUploadedAttachment).not.toHaveBeenCalled();
    });

    it("shows live upload progress in the staging area while sending and disappears once sent", async () => {
        const listeners = new Set<(event: unknown) => void>();
        Object.defineProperty(window, "electronAPI", {
            value: {
                onCoreEvent: (callback: (event: unknown) => void) => {
                    listeners.add(callback);
                    return () => { listeners.delete(callback); };
                },
            },
            configurable: true,
            writable: true,
        });

        let resolveUpload!: (value: ReturnType<typeof uploadedAttachment>) => void;
        let capturedUploadId = "";
        mockUploadAttachmentFile.mockImplementationOnce((
            _clientId: string,
            _roomId: string,
            _file: File,
            _filename: string,
            _mimeType: string,
            uploadId: string,
        ) => {
            capturedUploadId = uploadId;
            return new Promise((resolve) => { resolveUpload = resolve; });
        });

        try {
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

            const file = new File([new Uint8Array(2048)], "demo.mp4", { type: "video/mp4" });
            await act(async () => {
                composerRef.current?.addAttachmentFiles([file]);
            });
            expect(mockUploadAttachmentFile).not.toHaveBeenCalled();
            expect(container.querySelector('[role="progressbar"]')).toBeNull();

            const submitButton = container.querySelector('[data-testid="submit"]');
            await act(async () => {
                submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
                await Promise.resolve();
            });

            expect(mockUploadAttachmentFile).toHaveBeenCalledTimes(1);
            expect(capturedUploadId).not.toBe("");
            expect(container.querySelector('[role="progressbar"]')).not.toBeNull();

            await act(async () => {
                for (const listener of listeners) {
                    listener({
                        domain: "AttachmentUploadProgress",
                        payload: {
                            progress: {
                                uploadId: capturedUploadId,
                                phase: "encrypting",
                                bytesSent: 1024,
                                totalBytes: 2048,
                            },
                        },
                    });
                }
            });
            expect(container.textContent).toContain("Encrypting");
            expect(container.textContent).toContain("50%");
            expect(container.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("50");

            await act(async () => {
                for (const listener of listeners) {
                    listener({
                        domain: "AttachmentUploadProgress",
                        payload: {
                            progress: {
                                uploadId: capturedUploadId,
                                phase: "uploading",
                                bytesSent: 1536,
                                totalBytes: 2048,
                            },
                        },
                    });
                }
            });
            expect(container.textContent).toContain("Uploading");
            expect(container.textContent).toContain("75%");
            expect(container.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("75");

            await act(async () => {
                resolveUpload(uploadedAttachment("demo.mp4", "video/mp4", 2048));
            });

            expect(mockSendUploadedAttachment).toHaveBeenCalledTimes(1);
            expect(container.textContent).not.toContain("demo.mp4");
            expect(container.querySelector('[role="progressbar"]')).toBeNull();
        } finally {
            Reflect.deleteProperty(window, "electronAPI");
        }
    });

    it("cancels an in-flight upload when removed from the staging area and keeps the draft text", async () => {
        mockUploadAttachmentFile.mockImplementationOnce(() => new Promise(() => {}));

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

        const typeButton = container.querySelector('[data-testid="type-message"]');
        await act(async () => {
            typeButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            composerRef.current?.addAttachmentFiles([new File(["video"], "clip.mp4", { type: "video/mp4" })]);
        });

        const submitButton = container.querySelector('[data-testid="submit"]');
        await act(async () => {
            submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            await Promise.resolve();
        });

        const removeButton = container.querySelector('button[aria-label="Remove clip.mp4"]') as HTMLButtonElement | null;
        expect(removeButton).not.toBeNull();
        expect(removeButton?.disabled).toBe(false);

        await act(async () => {
            removeButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(mockCancelAttachmentUpload).toHaveBeenCalledTimes(1);
        expect(mockSendUploadedAttachment).not.toHaveBeenCalled();
        expect(mockSendMessage).not.toHaveBeenCalled();
        expect(container.textContent).not.toContain("clip.mp4");
        expect(container.querySelector('[data-testid="mock-editor"]')?.getAttribute("data-value")).toBe("hello");
    });
});
