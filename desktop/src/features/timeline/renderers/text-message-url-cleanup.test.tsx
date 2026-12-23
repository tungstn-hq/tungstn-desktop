// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    cleanupTextMessageElectronApi, cleanupTextMessageTestRoot, createTextMessageTestRoot,
    installTextMessageElectronApi, mockFetchUrlPreview, mockOpenExternal,
    resetTextMessageRendererMocks, type TextMessageTestRoot,
} from "./text-message-test-harness";
import { TextMessage } from "./text-message";
import { clearTextMessageLinkPreviewCache } from "./text/link-preview";
import { commitPreference } from "@/core/preferences/preference-commits";
import { preferenceKeys } from "@/core/preferences/preference-keys";
import { resolveUrlCleanupPolicy } from "../model/url-cleanup/use-url-cleanup-policy";
import { renderMessageBody } from "./text/message-body-renderer";
import { DEFAULT_URL_CLEANUP_POLICY as on, DISABLED_URL_CLEANUP_POLICY as off } from "../model/url-cleanup/policy";

const mocks = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), copy: vi.fn() }));
vi.mock("@/core/bridge/preferences", () => ({ getPreference: mocks.get, setPreference: mocks.set }));
vi.mock("@/core/platform/clipboard", () => ({ writeClipboardText: mocks.copy }));

const dirty = "https://www.youtube.com/watch?v=marQriyYulo&utm_source=chat#section";
const clean = "https://www.youtube.com/watch?v=marQriyYulo#section";
const image = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";
let sequence = 0;

describe("URL cleanup across received messages and account preferences", () => {
    let testRoot: TextMessageTestRoot;
    let props: ComponentProps<typeof TextMessage>;

    beforeEach(() => {
        testRoot = createTextMessageTestRoot();
        resetTextMessageRendererMocks();
        clearTextMessageLinkPreviewCache();
        installTextMessageElectronApi();
        mocks.get.mockReset().mockResolvedValue(null);
        mocks.set.mockReset().mockResolvedValue(undefined);
        mocks.copy.mockReset().mockResolvedValue(undefined);
        mockFetchUrlPreview.mockImplementation(async (url: string) => ({
            url, title: "Synthetic preview", description: null, image_url: image, site_name: "YouTube", author_name: null, embed_url: null,
        }));
        props = {
            clientId: `cleanup-${sequence++}`, roomId: "!room:example.org", eventId: "$event",
            body: dirty, formattedBody: null, format: null, autoplayGifs: true,
            collapseImagesByDefault: false, previewMedia: false, previewUrls: true,
            roomEmoticonMap: new Map(), mentionedUserIds: [], roomMention: false,
        };
    });

    afterEach(async () => {
        await cleanupTextMessageTestRoot(testRoot);
        cleanupTextMessageElectronApi();
        clearTextMessageLinkPreviewCache();
    });

    async function render() {
        await act(async () => { testRoot.root.render(createElement(TextMessage, props)); });
    }

    async function setEnabled(enabled: boolean) {
        const key = preferenceKeys.accountPrivacyUrlTrackingCleanup(props.clientId);
        await act(async () => { await commitPreference({ key, value: enabled }); });
        expect(mocks.set).toHaveBeenLastCalledWith(key, enabled);
    }

    it("waits for a saved preference before previews, then restores originals immediately when disabled", async () => {
        let loaded!: (value: boolean) => void;
        mocks.get.mockReturnValue(new Promise<boolean>((resolve) => { loaded = resolve; }));
        const originalEvent = JSON.stringify(props);
        await render();
        expect(mockFetchUrlPreview).not.toHaveBeenCalled();
        await act(async () => { testRoot.container.querySelector<HTMLAnchorElement>("a")!.click(); });
        expect(mockOpenExternal).not.toHaveBeenCalled();
        await act(async () => { loaded(true); });
        expect(mockOpenExternal).toHaveBeenCalledExactlyOnceWith(clean);
        expect(mockFetchUrlPreview).toHaveBeenCalledExactlyOnceWith(clean);
        expect(testRoot.container.querySelector(".rich-text a")?.textContent).toBe(clean);
        expect(testRoot.container.querySelector("img")?.getAttribute("src")).toBe(image);

        await setEnabled(false);
        expect(testRoot.container.querySelector(".rich-text a")?.getAttribute("href")).toBe(dirty);
        expect(testRoot.container.querySelector(".rich-text a")?.textContent).toBe(dirty);
        // Canonical OEmbed caching deduplicates tracking-parameter variants for the same account.
        expect(mockFetchUrlPreview).toHaveBeenCalledTimes(1);
        await act(async () => { testRoot.container.querySelector<HTMLAnchorElement>(".rich-text a")?.click(); });
        expect(mockOpenExternal).toHaveBeenLastCalledWith(dirty);
        expect(JSON.stringify(props)).toBe(originalEvent);

        await setEnabled(true);
        expect(testRoot.container.querySelector(".rich-text a")?.getAttribute("href")).toBe(clean);
        expect(mockFetchUrlPreview).toHaveBeenCalledTimes(1);
    });

    it("keeps accounts separate and never fetches with the previous account's policy", async () => {
        mocks.get.mockResolvedValueOnce(false);
        await render();
        expect(mockFetchUrlPreview).toHaveBeenCalledExactlyOnceWith(dirty);
        const previousAccount = props.clientId;
        props = { ...props, clientId: `cleanup-switch-${sequence++}` };
        let loaded!: (value: boolean) => void;
        mocks.get.mockReturnValueOnce(new Promise<boolean>((resolve) => { loaded = resolve; }));
        await render();
        expect(testRoot.container.querySelector("[data-timeline-url-preview]")).toBeNull();
        expect(mockFetchUrlPreview).toHaveBeenCalledTimes(1);
        await act(async () => { loaded(true); });
        expect(mockFetchUrlPreview).toHaveBeenLastCalledWith(clean);
        expect((await resolveUrlCleanupPolicy(previousAccount)).enabled).toBe(false);
        expect((await resolveUrlCleanupPolicy(props.clientId)).enabled).toBe(true);
    });

    it("shares an in-flight preference with sending and ignores a late read after a committed change", async () => {
        let loaded!: (value: boolean) => void;
        mocks.get.mockReturnValue(new Promise<boolean>((resolve) => { loaded = resolve; }));
        await render();
        const sending = resolveUrlCleanupPolicy(props.clientId);
        expect(mocks.get).toHaveBeenCalledTimes(1);
        await setEnabled(false);
        await act(async () => { loaded(true); });
        expect((await sending).enabled).toBe(false);
        expect(testRoot.container.querySelector("a")?.getAttribute("href")).toBe(dirty);
        expect(mockFetchUrlPreview).toHaveBeenCalledExactlyOnceWith(dirty);
    });

    it("keeps preview consent authoritative", async () => {
        props = { ...props, previewUrls: false };
        await render();
        expect(testRoot.container.querySelector("a")?.getAttribute("href")).toBe(clean);
        expect(mockFetchUrlPreview).not.toHaveBeenCalled();
    });

    it("uses the same destination for nested clicks, keyboard-style clicks, middle clicks and Copy link", async () => {
        props = { ...props, previewUrls: false, body: "Documentation", format: "org.matrix.custom.html", formattedBody: `<a href="${dirty}"><strong>Documentation</strong></a>` };
        await render();
        const link = testRoot.container.querySelector("a")!;
        const bold = link.querySelector("strong")!;
        await act(async () => {
            bold.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            link.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
            bold.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 }));
        });
        expect(mockOpenExternal.mock.calls).toEqual([[clean], [clean], [clean]]);
        await act(async () => { bold.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 })); });
        const action = document.querySelector<HTMLElement>('[role="menuitem"]');
        expect(action?.textContent).toContain("Copy link");
        await act(async () => { action?.click(); });
        expect(mocks.copy).toHaveBeenCalledExactlyOnceWith(clean);

        props = { ...props, formattedBody: `<code><a href="${dirty}">${dirty}</a></code>` };
        await render();
        const codeLink = testRoot.container.querySelector<HTMLAnchorElement>("code a")!;
        await act(async () => {
            codeLink.click();
            codeLink.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        });
        await act(async () => { document.querySelector<HTMLElement>('[role="menuitem"]')?.click(); });
        expect(mockOpenExternal).toHaveBeenLastCalledWith(dirty);
        expect(mocks.copy).toHaveBeenLastCalledWith(dirty);
    });
});

describe("sanitized URL presentation", () => {
    const base = { cachePrefix: "cleanup-test", eventId: "$rich", fallbackEmoticonHtml: null, mentionCtx: { selfUserId: null, mentionedUserIds: [], roomMention: false } };

    it("preserves labels, code, entities and sanitization, with policy-aware caches", () => {
        const formattedBody = `<p><a href="${dirty}" title="Original title" onclick="evil()">${dirty}</a> <a href="${dirty}">documentation &amp; examples</a> <a href="${dirty}"><b>${dirty}</b></a><code><a href="${dirty}">${dirty}</a></code><script>evil()</script></p>`;
        const input = { ...base, body: "fallback", formattedBody, format: "org.matrix.custom.html" };
        const rendered = renderMessageBody({ ...input, urlCleanupPolicy: on });
        expect(rendered.kind).toBe("rich");
        if (rendered.kind !== "rich") return;
        const template = document.createElement("template");
        template.innerHTML = rendered.html;
        const links = template.content.querySelectorAll("a");
        expect(links[0]?.textContent).toBe(clean);
        expect(links[0]?.getAttribute("title")).toBe("Original title");
        expect(links[1]?.textContent).toBe("documentation & examples");
        expect(links[2]?.textContent).toBe(dirty);
        expect(links[2]?.getAttribute("href")).toBe(clean);
        expect(links[3]?.getAttribute("href")).toBe(dirty);
        expect(rendered.html).not.toContain("evil()");
        const disabled = renderMessageBody({ ...input, urlCleanupPolicy: off });
        expect(disabled).not.toEqual(rendered);
        expect(renderMessageBody({ ...input, urlCleanupPolicy: on })).toBe(rendered);
        expect(renderMessageBody({ ...input, urlCleanupPolicy: { ...on, rulesRevision: "next" } })).not.toBe(rendered);
        expect(input.formattedBody).toBe(formattedBody);
    });

    it("does not reinterpret received plain text as Markdown", () => {
        const rendered = renderMessageBody({ ...base, body: `\`${dirty}\` **bold**`, formattedBody: null });
        expect(rendered.kind).toBe("rich");
        if (rendered.kind !== "rich") return;
        expect(rendered.html).toContain(clean);
        expect(rendered.html).toContain("**bold**");
        expect(rendered.html).not.toContain("<code>");
        expect(rendered.html).not.toContain("<strong>");
    });
});
