// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    cleanupComposerTestDom,
    Composer,
    type ComposerTestDom,
    keydown,
    mockPreferenceValues,
    setupComposerTestDom,
} from "./composer-test-harness";

describe("Composer picker flow", () => {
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

    it("shows the upload hint when its hidden file input receives keyboard focus", async () => {
        await act(async () => {
            root.render(createElement(Composer, {
                roomId: "!room:example.com",
                clientId: "client",
                effectiveEmojiEntries: [],
                emoticonMap: new Map(),
                customGifResults: [],
                replyingTo: null,
                onClearReply: vi.fn(),
                onScrollToBottom: vi.fn(),
            }));
        });
        const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
        const label = container.querySelector<HTMLLabelElement>(`label[for="${input.id}"]`)!;
        expect(input.nextElementSibling).toBe(label);
        expect(input.hasAttribute("title")).toBe(false);
        expect(label.hasAttribute("title")).toBe(false);

        await act(async () => input.focus());
        expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("Upload file or image");
        await act(async () => {
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        });
        expect(document.querySelector('[role="tooltip"]')).toBeNull();
        expect(document.activeElement).toBe(input);
    });

    it("opens and closes emoji/gif pickers with outside click dismissal", async () => {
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

        const emojiButton = container.querySelector('button[aria-label="Emoji picker"]');
        const gifButton = container.querySelector('button[aria-label="GIF picker"]');
        expect(emojiButton).not.toBeNull();
        expect(gifButton).not.toBeNull();
        expect(container.querySelector('[data-testid="emoji-picker-content"]')).toBeNull();
        expect(container.querySelector('[data-testid="gif-picker-content"]')).toBeNull();

        await act(async () => {
            emojiButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(container.querySelector('[data-testid="emoji-picker-content"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="gif-picker-content"]')).toBeNull();

        await act(async () => {
            gifButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(container.querySelector('[data-testid="emoji-picker-content"]')).toBeNull();
        expect(container.querySelector('[data-testid="gif-picker-content"]')).not.toBeNull();

        await act(async () => {
            document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        });
        expect(container.querySelector('[data-testid="emoji-picker-content"]')).toBeNull();
        expect(container.querySelector('[data-testid="gif-picker-content"]')).toBeNull();
    });

    it("closes regular emoji and GIF pickers with Escape", async () => {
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

        const editor = container.querySelector<HTMLElement>('[data-testid="mock-editor"]');
        const emojiButton = container.querySelector('button[aria-label="Emoji picker"]');
        const gifButton = container.querySelector('button[aria-label="GIF picker"]');
        expect(editor).not.toBeNull();
        expect(emojiButton).not.toBeNull();
        expect(gifButton).not.toBeNull();

        await act(async () => {
            emojiButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(container.querySelector('[data-testid="emoji-picker-content"]')).not.toBeNull();

        let emojiEscape!: KeyboardEvent;
        await act(async () => {
            emojiEscape = keydown(editor!, "Escape");
        });
        expect(emojiEscape.defaultPrevented).toBe(true);
        expect(container.querySelector('[data-testid="emoji-picker-content"]')).toBeNull();
        expect(emojiButton?.getAttribute("aria-expanded")).toBe("false");
        expect(document.activeElement).toBe(emojiButton);

        await act(async () => {
            gifButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(container.querySelector('[data-testid="gif-picker-content"]')).not.toBeNull();

        let gifEscape!: KeyboardEvent;
        expect(gifButton?.getAttribute("aria-expanded")).toBe("true");
        const popupId = gifButton?.getAttribute("aria-controls");
        expect(popupId).toBeTruthy();
        expect(document.getElementById(popupId!)?.contains(container.querySelector('[data-testid="gif-picker-content"]'))).toBe(true);
        await act(async () => {
            gifEscape = keydown(editor!, "Escape");
        });
        expect(gifEscape.defaultPrevented).toBe(true);
        expect(container.querySelector('[data-testid="gif-picker-content"]')).toBeNull();
        expect(gifButton?.getAttribute("aria-expanded")).toBe("false");
        expect(document.activeElement).toBe(gifButton);
    });

    it("suppresses derived autocomplete and compact GIF picker with Escape without clearing the draft", async () => {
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

        const editor = container.querySelector<HTMLElement>('[data-testid="mock-editor"]');
        const setQueryButton = container.querySelector('[data-testid="set-query"]');
        const typeGifCommandButton = container.querySelector('[data-testid="type-gif-command"]');
        expect(editor).not.toBeNull();
        expect(setQueryButton).not.toBeNull();
        expect(typeGifCommandButton).not.toBeNull();

        await act(async () => {
            setQueryButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(container.querySelector("[data-composer-autocomplete-option]")).not.toBeNull();

        let autocompleteEscape!: KeyboardEvent;
        await act(async () => {
            autocompleteEscape = keydown(editor!, "Escape");
        });
        expect(autocompleteEscape.defaultPrevented).toBe(true);
        expect(container.querySelector("[data-composer-autocomplete-option]")).toBeNull();
        expect(editor?.getAttribute("data-value")).toBe("@bi");

        await act(async () => {
            typeGifCommandButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(container.querySelector('[data-testid="compact-gif-picker-content"]')).not.toBeNull();
        expect(container.querySelector('[data-slash-command-input-root="gif"]')).not.toBeNull();

        const gifQueryInput = container.querySelector<HTMLElement>('[data-slash-command-param-input="query"]');
        expect(gifQueryInput).not.toBeNull();

        let compactGifEscape!: KeyboardEvent;
        await act(async () => {
            compactGifEscape = keydown(gifQueryInput!, "Escape");
        });
        expect(compactGifEscape.defaultPrevented).toBe(true);
        expect(container.querySelector('[data-testid="compact-gif-picker-content"]')).toBeNull();
        expect(container.querySelector('[data-slash-command-input-root="gif"]')).not.toBeNull();
        const clearedGifQueryInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="query"]');
        expect(clearedGifQueryInput?.value).toBe("");

        let emptyGifCommandEscape!: KeyboardEvent;
        await act(async () => {
            emptyGifCommandEscape = keydown(clearedGifQueryInput!, "Escape");
        });
        expect(emptyGifCommandEscape.defaultPrevented).toBe(true);
        expect(container.querySelector('[data-slash-command-input-root="gif"]')).toBeNull();
        expect(container.querySelector('[data-testid="mock-editor"]')?.getAttribute("data-value")).toBe("");
    });

    it("hides the gif picker button when gif search is disabled in settings", async () => {
        mockPreferenceValues.set("tenorGifSearch", false);

        await act(async () => {
            root.render(
                createElement(Composer, {
                    roomId: "!room:example.com",
                    clientId: "client",
                    effectiveEmojiEntries: [],
                    emoticonMap: new Map(),
                    customGifResults: [{
                        id: "custom-sticker",
                        title: "Custom sticker",
                        previewUrl: "https://example.com/sticker-preview.png",
                        fullResUrl: "https://example.com/sticker.png",
                        width: 128,
                        height: 128,
                        mimeType: "image/png",
                    }],
                    replyingTo: null,
                    onClearReply: vi.fn(),
                    onScrollToBottom: vi.fn(),
                }),
            );
        });

        expect(container.querySelector('button[aria-label="GIF picker"]')).toBeNull();
        expect(container.querySelector('button[aria-label="Emoji picker"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="gif-picker-content"]')).toBeNull();
    });
});
