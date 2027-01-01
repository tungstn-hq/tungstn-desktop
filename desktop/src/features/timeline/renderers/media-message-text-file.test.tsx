// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeClipboardText } from "@/core/platform/clipboard";
import {
    cleanupMediaRendererElectronApi,
    cleanupMediaRendererTestRoot,
    createMediaRendererTestRoot,
    emitMediaDownloadFinished,
    flushPromises,
    installMediaRendererElectronApi,
    installResizeObserverMock,
    mockCopyMediaDownloadFile,
    mockFetchMedia,
    mockFetchMediaSource,
    mockGetMediaDownloadStatus,
    mockOpenMediaDownload,
    mockReadMediaDownload,
    mockStartMediaDownload,
    mockStartMediaDownloadDrag,
    resetMediaRendererMocks,
    restoreResizeObserverMock,
    type MediaRendererTestRoot,
    type ResizeObserverMockState,
} from "./media-message-test-harness";
import { FileMessage } from "./media/file-message";
import { TEXT_FILE_DOWNLOAD_LIMIT } from "./media/text-file-preview";
import { TextFileMessage } from "./media/text-file-message";
import type { MediaDownloadController } from "./media/use-media-download";

vi.mock("@/core/platform/clipboard", () => ({ writeClipboardText: vi.fn().mockResolvedValue(undefined) }));

describe("text file attachment previews", () => {
    let testRoot: MediaRendererTestRoot;
    let resizeObserverMock: ResizeObserverMockState;

    beforeEach(() => {
        vi.mocked(writeClipboardText).mockClear();
        testRoot = createMediaRendererTestRoot();
        resetMediaRendererMocks();
        installMediaRendererElectronApi();
        resizeObserverMock = installResizeObserverMock();
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await cleanupMediaRendererTestRoot(testRoot);
        cleanupMediaRendererElectronApi();
        restoreResizeObserverMock(resizeObserverMock);
    });

    async function renderFile(props: Partial<ComponentProps<typeof FileMessage>>) {
        await act(async () => {
            testRoot.root.render(createElement(FileMessage, {
                clientId: "client-1",
                body: "settings.json",
                url: "mxc://example/text-preview",
                size: 1024,
                previewMedia: true,
                ...props,
            }));
        });
        await flushPromises();
    }

    async function waitForPreview() {
        await vi.waitFor(() => expect(testRoot.container.querySelector("[data-text-file-preview]")).not.toBeNull());
        return testRoot.container;
    }

    it("uses highlighted code with a filename, download action, and full collapse control", async () => {
        const source = '{"enabled": true, "html": "<img src=x onerror=alert(1)>"}';
        mockFetchMedia.mockResolvedValue({ data: window.btoa(source), mimeType: "application/json" });
        await renderFile({ url: "mxc://example/preview-json" });
        const container = await waitForPreview();
        expect(container.querySelector("pre > code")?.textContent).toBe(source);
        expect(container.querySelector("code.language-json .hljs-attr")).not.toBeNull();
        expect(container.querySelector("img")).toBeNull();
        expect(container.querySelector("[data-code-block-footer]")?.textContent).toContain("settings.json");
        expect(container.querySelector("button[aria-label='Download']")).not.toBeNull();
        expect(mockStartMediaDownload).not.toHaveBeenCalled();
        await act(async () => { container.querySelector<HTMLButtonElement>("button[aria-label='Copy code']")!.click(); });
        expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith(source);

        const toggle = container.querySelector<HTMLButtonElement>("[data-code-block-toggle]")!;
        await act(async () => { toggle.click(); });
        expect(container.querySelector("[data-code-block-state='collapsed']")).not.toBeNull();
        expect(toggle.getAttribute("aria-expanded")).toBe("false");
        await act(async () => { toggle.click(); });
        expect(container.querySelector("pre > code")?.textContent).toBe(source);
        expect(toggle.getAttribute("aria-expanded")).toBe("true");
    });

    it("previews encrypted attachments through their encrypted media source", async () => {
        const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted-text" } });
        mockFetchMediaSource.mockResolvedValue({ data: window.btoa("print('encrypted')"), mimeType: "text/x-python" });
        await renderFile({ body: "script.py", sourceJson });
        const container = await waitForPreview();
        expect(mockFetchMediaSource).toHaveBeenCalledWith("client-1", sourceJson);
        expect(mockFetchMedia).not.toHaveBeenCalled();
        expect(container.querySelector("code.language-python")?.textContent).toBe("print('encrypted')");
    });

    it.each(["saved text", ""])("reads saved text %j locally and retains the open and folder actions", async (text) => {
        mockGetMediaDownloadStatus.mockResolvedValue({
            downloaded: true, downloadedAt: 1, filename: "saved.txt", size: 12,
            localUrl: "tungstn-media-download://saved-text",
        });
        mockReadMediaDownload.mockResolvedValue({ ok: true, bytes: new TextEncoder().encode(text), mimeType: "text/plain" });
        await renderFile({ body: "saved.txt", url: `mxc://example/saved-text-${text.length}` });
        const container = await waitForPreview();
        expect(mockReadMediaDownload).toHaveBeenCalled();
        expect(mockFetchMedia).not.toHaveBeenCalled();
        expect(container.querySelector("code")?.textContent).toBe(text);
        expect(container.querySelectorAll("button[aria-label='Show in folder']")).toHaveLength(1);
        await act(async () => { container.querySelector<HTMLButtonElement>("button[aria-label='Open']")?.click(); });
        expect(mockOpenMediaDownload).toHaveBeenCalled();
    });

    it.each([
        ["notes.md", "# Heading", "text/markdown", "reveal-only-md"],
        ["script.py", "print('hi')", "text/x-python", "reveal-only-py"],
    ])("renders a single Show in folder action for downloaded reveal-only %s", async (filename, text, mimeType, mediaId) => {
        mockGetMediaDownloadStatus.mockResolvedValue({
            downloaded: true, downloadedAt: 1, filename, size: text.length,
            localUrl: "tungstn-media-download://reveal-only-text",
        });
        mockReadMediaDownload.mockResolvedValue({ ok: true, bytes: new TextEncoder().encode(text), mimeType });
        await renderFile({ body: filename, url: `mxc://example/${mediaId}`, mimeType });
        const container = await waitForPreview();
        expect(container.querySelector("code")?.textContent).toBe(text);
        expect(container.querySelector("button[aria-label='Open']")).toBeNull();
        const showInFolderButtons = container.querySelectorAll<HTMLButtonElement>("button[aria-label='Show in folder']");
        expect(showInFolderButtons).toHaveLength(1);
        await act(async () => { showInFolderButtons[0]?.click(); });
        expect(mockOpenMediaDownload).toHaveBeenCalledTimes(1);
    });

    it.each([
        { url: "mxc://example/previews-off", previewMedia: false },
        { url: "mxc://example/large-text", size: TEXT_FILE_DOWNLOAD_LIMIT + 1 },
        { url: "mxc://example/archive-file", body: "archive.zip" },
        { url: "mxc://send-queue.localhost/text-upload" },
    ])("keeps the attachment card without fetching $url", async (props) => {
        await renderFile(props);
        await vi.waitFor(() => expect(testRoot.container.textContent).toContain(props.body ?? "settings.json"));
        expect(testRoot.container.querySelector("[data-text-file-preview]")).toBeNull();
        expect(mockFetchMedia).not.toHaveBeenCalled();
        expect(mockFetchMediaSource).not.toHaveBeenCalled();
    });

    it("falls back to the normal file card for binary data", async () => {
        mockFetchMedia.mockResolvedValue({ data: window.btoa("binary\u0000content"), mimeType: "application/octet-stream" });
        await renderFile({ url: "mxc://example/binary-named-json" });
        await vi.waitFor(() => expect(mockFetchMedia).toHaveBeenCalled());
        await flushPromises();
        expect(testRoot.container.querySelector("pre")).toBeNull();
        expect(testRoot.container.textContent).toContain("Download");
    });

    it("ignores an old preview that finishes after the attachment changes", async () => {
        let finishOld!: (value: { data: string; mimeType: string }) => void;
        mockFetchMedia.mockReturnValueOnce(new Promise((resolve) => { finishOld = resolve; }));
        await renderFile({ url: "mxc://example/slow-old-preview" });
        await vi.waitFor(() => expect(mockFetchMedia).toHaveBeenCalled());
        mockFetchMedia.mockResolvedValue({ data: window.btoa("new text"), mimeType: "text/plain" });
        await renderFile({ body: "new.txt", url: "mxc://example/new-preview" });
        const container = await waitForPreview();
        await act(async () => { finishOld({ data: window.btoa("old text"), mimeType: "text/plain" }); });
        expect(container.querySelector("code")?.textContent).toBe("new text");
        expect(container.textContent).not.toContain("old text");
    });

    it("does not auto-fetch text previews when size is null without a local download", async () => {
        await renderFile({
            body: "unknown-size.txt",
            size: null,
            url: "mxc://example/unknown-size-plain",
        });
        expect(testRoot.container.querySelector("[data-text-file-preview]")).toBeNull();
        expect(testRoot.container.textContent).toContain("unknown-size.txt");
        expect(mockFetchMedia).not.toHaveBeenCalled();
        expect(mockFetchMediaSource).not.toHaveBeenCalled();

        const sourceJson = JSON.stringify({ file: { url: "mxc://example/unknown-size-encrypted" } });
        await renderFile({
            body: "secret.txt",
            size: null,
            sourceJson,
            url: "",
        });
        expect(testRoot.container.querySelector("[data-text-file-preview]")).toBeNull();
        expect(mockFetchMedia).not.toHaveBeenCalled();
        expect(mockFetchMediaSource).not.toHaveBeenCalled();
    });

    it("negative-caches binary, oversized, and failed previews so remounts do not re-fetch", async () => {
        // 1. Binary content
        mockFetchMedia.mockResolvedValue({ data: window.btoa("bad\u0000binary"), mimeType: "text/plain" });
        await renderFile({ body: "fake.txt", url: "mxc://example/neg-cache-binary" });
        await vi.waitFor(() => expect(mockFetchMedia).toHaveBeenCalledTimes(1));
        await flushPromises();
        await act(async () => { testRoot.root.render(null); });
        await renderFile({ body: "fake.txt", url: "mxc://example/neg-cache-binary" });
        expect(mockFetchMedia).toHaveBeenCalledTimes(1);
        expect(testRoot.container.querySelector("[data-text-file-preview]")).toBeNull();

        // 2. Oversized response despite small metadata size
        mockFetchMedia.mockClear();
        mockFetchMedia.mockResolvedValue({
            data: window.btoa("a".repeat(TEXT_FILE_DOWNLOAD_LIMIT + 1)),
            mimeType: "text/plain",
        });
        await renderFile({ body: "huge.txt", size: 1024, url: "mxc://example/neg-cache-oversized" });
        await vi.waitFor(() => expect(mockFetchMedia).toHaveBeenCalledTimes(1));
        await flushPromises();
        await act(async () => { testRoot.root.render(null); });
        await renderFile({ body: "huge.txt", size: 1024, url: "mxc://example/neg-cache-oversized" });
        expect(mockFetchMedia).toHaveBeenCalledTimes(1);
        expect(testRoot.container.querySelector("[data-text-file-preview]")).toBeNull();

        // 3. Rejected fetch
        mockFetchMedia.mockClear();
        mockFetchMedia.mockRejectedValue(new Error("network failed"));
        await renderFile({ body: "broken.txt", size: 512, url: "mxc://example/neg-cache-failed" });
        await vi.waitFor(() => expect(mockFetchMedia).toHaveBeenCalledTimes(1));
        await flushPromises();
        await act(async () => { testRoot.root.render(null); });
        await renderFile({ body: "broken.txt", size: 512, url: "mxc://example/neg-cache-failed" });
        expect(mockFetchMedia).toHaveBeenCalledTimes(1);
        expect(testRoot.container.querySelector("[data-text-file-preview]")).toBeNull();
    });

    it("enables local preview when a size-null text file is downloaded without calling fetch_media", async () => {
        await renderFile({
            body: "notes.txt",
            size: null,
            url: "mxc://example/size-null-downloaded-later",
        });
        expect(testRoot.container.querySelector("[data-text-file-preview]")).toBeNull();
        expect(mockFetchMedia).not.toHaveBeenCalled();

        const downloadBtn = testRoot.container.querySelector<HTMLButtonElement>("button");
        await vi.waitFor(() => expect(downloadBtn?.disabled).toBe(false));
        await act(async () => { downloadBtn?.click(); });
        await flushPromises();

        expect(mockStartMediaDownload).toHaveBeenCalledTimes(1);
        const startReq = mockStartMediaDownload.mock.calls[0]?.[0] as { mediaKey: string };
        mockReadMediaDownload.mockResolvedValue({
            bytes: new TextEncoder().encode("loaded from local disk"),
            mimeType: "text/plain",
            ok: true,
        });

        await act(async () => {
            emitMediaDownloadFinished({
                downloadId: "11111111-1111-4111-8111-111111111111",
                filename: "notes.txt",
                localUrl: "tungstn-media-download://local/notes",
                mediaKey: startReq.mediaKey,
                size: 22,
                state: "completed",
            });
            await Promise.resolve();
        });

        const container = await waitForPreview();
        expect(container.querySelector("code")?.textContent).toBe("loaded from local disk");
        expect(mockReadMediaDownload).toHaveBeenCalledWith(startReq.mediaKey);
        expect(mockFetchMedia).not.toHaveBeenCalled();
        expect(mockFetchMediaSource).not.toHaveBeenCalled();
    });

    it("clears a network negative cache entry when the file later becomes available locally", async () => {
        mockFetchMedia.mockRejectedValueOnce(new Error("temporary fetch failure"));
        await renderFile({
            body: "recovered.txt",
            size: 64,
            url: "mxc://example/neg-cache-recover-local",
        });
        await vi.waitFor(() => expect(mockFetchMedia).toHaveBeenCalledTimes(1));
        await flushPromises();
        expect(testRoot.container.querySelector("[data-text-file-preview]")).toBeNull();

        const downloadBtn = testRoot.container.querySelector<HTMLButtonElement>("button");
        await vi.waitFor(() => expect(downloadBtn?.disabled).toBe(false));
        await act(async () => { downloadBtn?.click(); });
        await flushPromises();

        const startReq = mockStartMediaDownload.mock.calls[0]?.[0] as { mediaKey: string };
        mockReadMediaDownload.mockResolvedValue({
            bytes: new TextEncoder().encode("recovered from local download"),
            mimeType: "text/plain",
            ok: true,
        });

        await act(async () => {
            emitMediaDownloadFinished({
                downloadId: "11111111-1111-4111-8111-111111111111",
                filename: "recovered.txt",
                localUrl: "tungstn-media-download://local/recovered",
                mediaKey: startReq.mediaKey,
                size: 29,
                state: "completed",
            });
            await Promise.resolve();
        });

        const container = await waitForPreview();
        expect(container.querySelector("code")?.textContent).toBe("recovered from local download");
        expect(mockFetchMedia).toHaveBeenCalledTimes(1);
        expect(mockReadMediaDownload).toHaveBeenCalledWith(startReq.mediaKey);
    });

    it("disables primary download action and hides Save as on TextFileMessage when download is unavailable", async () => {
        const unavailableDownload: MediaDownloadController = {
            bytesPerSecond: null,
            bytesReceived: 0,
            downloadFailed: false,
            downloadId: null,
            downloadProgress: 0,
            downloadState: "idle",
            downloadStatus: {
                downloaded: false,
                downloadedAt: null,
                filename: null,
                localUrl: null,
                size: null,
            },
            errorCode: null,
            errorMessage: null,
            etaSeconds: null,
            handleCancel: vi.fn(),
            handleDiscardPartial: vi.fn(),
            handleDownload: vi.fn(),
            handleInvalidateDownloaded: vi.fn(),
            handleOpenDownloaded: vi.fn(),
            handlePrimaryAction: vi.fn(),
            handleResume: vi.fn(),
            handleRetry: vi.fn(),
            handleSaveAs: vi.fn(),
            handleShowDownloaded: vi.fn(),
            isBusy: false,
            isCancelling: false,
            isDiscardingPartial: false,
            isDownloading: false,
            isIndeterminate: false,
            isOpening: false,
            isResumable: false,
            mediaKey: null,
            progressPercent: 0,
            retryAfterMs: null,
            retryCountdownSeconds: null,
            showProgress: false,
            statusReady: true,
            totalBytes: null,
            unavailable: true,
        };

        await act(async () => {
            testRoot.root.render(createElement(TextFileMessage, {
                download: unavailableDownload,
                filename: "readme.txt",
                language: "plaintext",
                preview: { text: "hello", truncated: false },
                size: 5,
            }));
        });

        const primary = testRoot.container.querySelector<HTMLButtonElement>("[data-media-download-action='true']");
        expect(primary).not.toBeNull();
        expect(primary?.disabled).toBe(true);
        expect(testRoot.container.querySelector("[data-media-save-as='true']")).toBeNull();
    });

    it("attaches native file drag-out only to the non-code footer handle of downloaded text files", async () => {
        // Non-downloaded text file preview has no draggable handle.
        mockFetchMedia.mockResolvedValue({ data: window.btoa("const x = 1;"), mimeType: "text/javascript" });
        await renderFile({ body: "index.js", url: "mxc://example/drag-text-not-downloaded" });
        const nonDownloadedContainer = await waitForPreview();
        expect(nonDownloadedContainer.querySelector("[data-text-file-drag-handle='true']")).toBeNull();
        expect(nonDownloadedContainer.querySelector("[draggable='true']")).toBeNull();
        expect(mockStartMediaDownloadDrag).not.toHaveBeenCalled();

        // Downloaded text file exposes a draggable footer handle while leaving <code> unselected/non-draggable.
        mockGetMediaDownloadStatus.mockResolvedValue({
            downloaded: true,
            downloadedAt: 1,
            filename: "index.js",
            localUrl: "tungstn-media-download://local/index-js",
            size: 12,
        });
        mockReadMediaDownload.mockResolvedValue({
            bytes: new TextEncoder().encode("const x = 1;"),
            mimeType: "text/javascript",
            ok: true,
        });
        await renderFile({ body: "index.js", url: "mxc://example/drag-text-downloaded" });
        const container = await waitForPreview();

        const dragHandle = container.querySelector<HTMLElement>("[data-text-file-drag-handle='true']");
        expect(dragHandle).not.toBeNull();
        expect(dragHandle?.getAttribute("draggable")).toBe("true");
        expect(dragHandle?.getAttribute("data-media-download-draggable")).toBe("true");

        // Code block and <pre>/<code> remain non-draggable so users can select text freely.
        const codeEl = container.querySelector<HTMLElement>("pre > code");
        expect(codeEl).not.toBeNull();
        expect(codeEl?.closest("[draggable='true']")).toBeNull();
        const codeDragEvent = new Event("dragstart", { bubbles: true, cancelable: true });
        await act(async () => {
            codeEl?.dispatchEvent(codeDragEvent);
        });
        expect(codeDragEvent.defaultPrevented).toBe(false);
        expect(mockStartMediaDownloadDrag).not.toHaveBeenCalled();

        const mediaKey = mockGetMediaDownloadStatus.mock.calls.at(-1)?.[0] as string;
        const handleDragEvent = new Event("dragstart", { bubbles: true, cancelable: true });
        await act(async () => {
            dragHandle?.dispatchEvent(handleDragEvent);
        });
        expect(handleDragEvent.defaultPrevented).toBe(true);
        expect(mockStartMediaDownloadDrag).toHaveBeenCalledExactlyOnceWith({
            clientId: "client-1",
            mediaKey,
        });
    });

    it("exposes Copy file on downloaded text file previews and invalidates downloaded status on [missing]", async () => {
        const toastErrorSpy = vi.spyOn(toast, "error").mockImplementation(() => "");
        mockFetchMedia.mockResolvedValue({ data: window.btoa("const y = 2;"), mimeType: "text/javascript" });
        await renderFile({ body: "notes.js", url: "mxc://example/copy-text-not-downloaded" });
        const nonDownloadedContainer = await waitForPreview();
        expect(nonDownloadedContainer.querySelector("[data-text-file-copy-file='true']")).toBeNull();

        mockGetMediaDownloadStatus.mockResolvedValue({
            downloaded: true,
            downloadedAt: 1,
            filename: "notes.js",
            localUrl: "tungstn-media-download://local/notes-js",
            size: 12,
        });
        mockReadMediaDownload.mockResolvedValue({
            bytes: new TextEncoder().encode("const y = 2;"),
            mimeType: "text/javascript",
            ok: true,
        });
        await renderFile({ body: "notes.js", url: "mxc://example/copy-text-downloaded" });
        const container = await waitForPreview();

        const copyFileBtn = container.querySelector<HTMLButtonElement>("[data-text-file-copy-file='true']");
        expect(copyFileBtn).not.toBeNull();
        expect(copyFileBtn?.getAttribute("aria-label")).toBe("Copy file");

        const mediaKey = mockGetMediaDownloadStatus.mock.calls.at(-1)?.[0] as string;
        await act(async () => {
            copyFileBtn?.click();
            await Promise.resolve();
        });
        expect(mockCopyMediaDownloadFile).toHaveBeenCalledExactlyOnceWith({
            clientId: "client-1",
            mediaKey,
        });
        await vi.waitFor(() => {
            expect(copyFileBtn?.getAttribute("aria-label")).toBe("Copied to clipboard");
        });

        mockCopyMediaDownloadFile.mockRejectedValueOnce(new Error("Error: [missing] Media download not found"));
        await act(async () => {
            copyFileBtn?.click();
            await Promise.resolve();
        });
        await vi.waitFor(() => {
            expect(toastErrorSpy).toHaveBeenCalledWith("File is no longer available on disk.");
            expect(container.querySelector("[data-text-file-copy-file='true']")).toBeNull();
            expect(container.querySelector("button[aria-label='Download']")).not.toBeNull();
        });
    });
});
