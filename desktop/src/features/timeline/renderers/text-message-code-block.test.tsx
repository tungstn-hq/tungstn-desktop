// @vitest-environment happy-dom
import { act, createElement, StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeClipboardText } from "@/core/platform/clipboard";
import {
    cleanupTextMessageTestRoot,
    createTextMessageTestRoot,
    installResizeObserverMock,
    restoreResizeObserverMock,
    type ResizeObserverMockState,
    type TextMessageTestRoot,
} from "./text-message-test-harness";
import { RichTextContent } from "./text/rich-text-content";
import { enhanceRichTextHtml } from "../rich-text/highlight";

vi.mock("@/core/platform/clipboard", () => ({ writeClipboardText: vi.fn().mockResolvedValue(undefined) }));

describe("rich text code block controls", () => {
    let testRoot: TextMessageTestRoot;
    let resizeObserverMock: ResizeObserverMockState;

    beforeEach(() => {
        vi.mocked(writeClipboardText).mockClear();
        testRoot = createTextMessageTestRoot();
        resizeObserverMock = installResizeObserverMock();
    });

    afterEach(async () => {
        await cleanupTextMessageTestRoot(testRoot);
        restoreResizeObserverMock(resizeObserverMock);
        vi.useRealTimers();
    });

    async function renderHtml(html: string, className = "rich-text") {
        await act(async () => {
            testRoot.root.render(createElement(StrictMode, null, createElement(RichTextContent, {
                clientId: "code-client", roomId: "!code:example",
                html: enhanceRichTextHtml(html, html), className,
                roomEmoticonMap: new Map(),
            })));
        });
    }

    it("keeps code and independent collapse controls through parent rerenders", async () => {
        const html = '<p>Before</p><pre><code class="language-json">{"first":1}</code></pre><pre><code>second</code></pre>';
        await renderHtml(html);
        const container = testRoot.container;
        const toggles = container.querySelectorAll<HTMLButtonElement>("[data-code-block-toggle]");
        expect(toggles).toHaveLength(2);
        await act(async () => { toggles[0]!.click(); });
        expect(container.querySelectorAll("[data-code-block-state='collapsed']")).toHaveLength(1);

        await renderHtml(html, "rich-text changed");
        expect(container.querySelectorAll("[data-code-block-state='collapsed']")).toHaveLength(1);
        expect(Array.from(container.querySelectorAll("code"), (code) => code.textContent)).toEqual(['{"first":1}', "second"]);
        const toggle = container.querySelector<HTMLButtonElement>("[data-code-block-toggle]")!;
        expect(toggle.closest("[data-code-block-footer]")).not.toBeNull();
        await act(async () => { toggle.click(); });
        expect(container.querySelectorAll("[data-code-block-state='collapsed']")).toHaveLength(0);
    });

    it("replaces controls and code when a message is edited, and removes them with the block", async () => {
        await renderHtml('<pre><code class="language-js">const before = 1;</code></pre>');
        await renderHtml('<p>Edited</p><pre><code class="language-python">after = 2</code></pre>');
        expect(testRoot.container.querySelectorAll("[data-code-block-toggle]")).toHaveLength(1);
        expect(testRoot.container.querySelector("code.language-python")?.textContent).toBe("after = 2");
        expect(testRoot.container.textContent).not.toContain("before");
        await act(async () => { testRoot.container.querySelector<HTMLButtonElement>("button[aria-label='Copy code']")!.click(); });
        expect(writeClipboardText).toHaveBeenCalledWith("after = 2");
        await renderHtml("<p>Code removed</p>");
        expect(testRoot.container.textContent).toBe("Code removed");
        expect(testRoot.container.querySelector("[data-code-block-toggle]")).toBeNull();
    });

    it("copies the entire plain code while collapsed, preserving whitespace and literal markup", async () => {
        const source = 'const markup = "<b> & text";\n\n\tconsole.log(markup);\n';
        const escaped = source.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
        await renderHtml(`<pre><code class="language-js">${escaped}</code></pre>`);
        const container = testRoot.container;
        await act(async () => { container.querySelector<HTMLButtonElement>("[data-code-block-toggle]")!.click(); });
        const copy = container.querySelector<HTMLButtonElement>("button[aria-label='Copy code']")!;
        expect(copy.closest("[data-code-block-footer]")).not.toBeNull();
        vi.useFakeTimers();
        await act(async () => { copy.click(); });
        expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith(source);
        expect(copy.getAttribute("aria-label")).toBe("Copied to clipboard");
        expect(copy.querySelector(".lucide-check")).not.toBeNull();
        await act(async () => { vi.advanceTimersByTime(2000); });
        expect(copy.getAttribute("aria-label")).toBe("Copy code");
    });
});
