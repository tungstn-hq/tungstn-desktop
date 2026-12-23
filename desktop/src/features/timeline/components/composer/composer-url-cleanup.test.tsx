// @vitest-environment happy-dom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    cleanupComposerTestDom, Composer, type ComposerTestDom, mockSendMessage,
    mockSendUploadedAttachment, mockUploadAttachment, setupComposerTestDom, textTimelineEvent,
} from "./composer-test-harness";

const preferences = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/core/bridge/preferences", () => ({ getPreference: preferences.get }));

describe("authored attachment caption cleanup", () => {
    let dom: ComposerTestDom;
    beforeEach(() => { dom = setupComposerTestDom(); });
    afterEach(async () => { await cleanupComposerTestDom(dom); });

    it.each([true, false])("uses the resolved account policy (%s) and preserves attachment resources", async (enabled) => {
        preferences.get.mockResolvedValue(enabled);
        const dirty = "https://example.org/?id=42&utm_source=caption";
        const expected = enabled ? "https://example.org/?id=42" : dirty;
        const attachment = { filename: "pasted.png", mime_type: "image/png", size: 6, source_json: null, url: "https://media.example.org/image?utm_source=resource" };
        mockUploadAttachment.mockResolvedValueOnce(attachment);
        await act(async () => {
            dom.root.render(createElement(Composer, {
                clientId: `caption-${enabled}`, roomId: "!room:example.org", effectiveEmojiEntries: [],
                emoticonMap: new Map(), customGifResults: [], replyingTo: textTimelineEvent({ remote_event_id: "$reply" }),
                onClearReply: vi.fn(), onScrollToBottom: vi.fn(),
            }));
        });
        const editor = dom.container.querySelector<HTMLElement>('[data-testid="mock-editor"]')!;
        await act(async () => {
            editor.textContent = `[docs](${dirty})`;
            editor.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await act(async () => { dom.container.querySelector<HTMLButtonElement>('[data-testid="paste-attachment"]')!.click(); });
        await act(async () => { dom.container.querySelector<HTMLButtonElement>('[data-testid="submit"]')!.click(); });
        expect(mockSendMessage).not.toHaveBeenCalled();
        expect(mockSendUploadedAttachment).toHaveBeenCalledExactlyOnceWith(
            `caption-${enabled}`, "!room:example.org", attachment, "$reply",
            { caption: `[docs](${expected})`, formattedCaption: `<a href="${expected.replaceAll("&", "&amp;")}">docs</a>`, mentionedUserIds: [] },
        );
    });
});
