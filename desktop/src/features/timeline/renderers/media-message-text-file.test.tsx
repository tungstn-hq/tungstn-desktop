// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeClipboardText } from "@/core/platform/clipboard";
import {
    cleanupMediaRendererElectronApi,
    cleanupMediaRendererTestRoot,
    createMediaRendererTestRoot,
    flushPromises,
    installMediaRendererElectronApi,
    installResizeObserverMock,
    mockFetchMedia,
    mockFetchMediaSource,
    mockGetMediaDownloadStatus,
    mockOpenMediaDownload,
    mockReadMediaDownload,
    mockStartMediaDownload,
    resetMediaRendererMocks,
    restoreResizeObserverMock,
    type MediaRendererTestRoot,
    type ResizeObserverMockState,
} from "./media-message-test-harness";
import { FileMessage } from "./media/file-message";
import { TEXT_FILE_DOWNLOAD_LIMIT } from "./media/text-file-preview";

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
});
