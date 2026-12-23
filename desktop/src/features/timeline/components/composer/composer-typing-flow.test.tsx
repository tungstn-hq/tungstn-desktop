// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    cleanupComposerTestDom,
    Composer,
    type ComposerTestDom,
    mockSendTypingNotice,
    setupComposerTestDom,
} from "./composer-test-harness";

describe("Composer typing flow", () => {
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

    it("does not send typing notices for cursor-only composer changes", async () => {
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

        const cursorOnlyButton = container.querySelector('[data-testid="cursor-only"]');
        expect(cursorOnlyButton).not.toBeNull();

        await act(async () => {
            cursorOnlyButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(mockSendTypingNotice).not.toHaveBeenCalled();
    });

    it("stops typing immediately when sending a message", async () => {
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

        const typeButton = container.querySelector('[data-testid="type-message"]');
        const submitButton = container.querySelector('[data-testid="submit"]');
        expect(typeButton).not.toBeNull();
        expect(submitButton).not.toBeNull();

        await act(async () => {
            typeButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(mockSendTypingNotice).toHaveBeenCalledWith("client", "!room:example.com", true);

        await act(async () => {
            submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(mockSendTypingNotice).toHaveBeenLastCalledWith("client", "!room:example.com", false);
    });

    it("stops typing when the composer is cleared", async () => {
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

        const typeButton = container.querySelector('[data-testid="type-message"]');
        const clearButton = container.querySelector('[data-testid="clear-message"]');
        expect(typeButton).not.toBeNull();
        expect(clearButton).not.toBeNull();

        await act(async () => {
            typeButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        await act(async () => {
            clearButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(mockSendTypingNotice).toHaveBeenNthCalledWith(1, "client", "!room:example.com", true);
        expect(mockSendTypingNotice).toHaveBeenNthCalledWith(2, "client", "!room:example.com", false);
    });

    it("suppresses typing notices for /join and non-/me slash commands, stops active typing, and preserves /me <text>", async () => {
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

        const typeEditor = async (value: string) => act(async () => {
            const editor = container.querySelector<HTMLElement>('[data-testid="mock-editor"]')!;
            editor.textContent = value;
            editor.dispatchEvent(new Event("input", { bubbles: true }));
        });

        // Typing /join from empty sends zero typing notices
        await act(async () => {
            container.querySelector('[data-testid="type-join-command"]')?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(mockSendTypingNotice).not.toHaveBeenCalled();

        // Clear back to regular editor, type a real message (typing starts), then switch to /join (typing stops immediately!)
        const addressInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="roomAddress"]')!;
        await act(async () => {
            addressInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        });
        await act(async () => {
            container.querySelector<HTMLInputElement>('[data-slash-command-param-input="roomAddress"]')
                ?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        });

        await typeEditor("hello world");
        expect(mockSendTypingNotice).toHaveBeenLastCalledWith("client", "!room:example.com", true);
        mockSendTypingNotice.mockClear();

        await typeEditor("/leave");
        expect(mockSendTypingNotice).toHaveBeenCalledTimes(1);
        expect(mockSendTypingNotice).toHaveBeenCalledWith("client", "!room:example.com", false);
        mockSendTypingNotice.mockClear();

        // Reset back to plain editor and test /me without text vs /me with text
        const leaveInput = container.querySelector<HTMLInputElement>('input[data-composer-slash-command-name="leave"]')!;
        await act(async () => {
            leaveInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        });

        await typeEditor("/me   ");
        expect(mockSendTypingNotice).not.toHaveBeenCalled();

        const meInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="action"]')!;
        await act(async () => {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
            setter?.call(meInput, "waves");
            meInput.setSelectionRange(5, 5);
            meInput.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "waves" }));
        });
        expect(mockSendTypingNotice).toHaveBeenCalledWith("client", "!room:example.com", true);
    });
});
