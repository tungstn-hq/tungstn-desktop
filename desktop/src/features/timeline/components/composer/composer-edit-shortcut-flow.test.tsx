// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    cleanupComposerTestDom,
    Composer,
    type ComposerTestDom,
    keydown,
    mockSendMessageEdit,
    setupComposerTestDom,
    textTimelineEvent,
} from "./composer-test-harness";

describe("Composer edit shortcut flow", () => {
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

    it("requests editing the last editable own message with ArrowUp from an empty composer", async () => {
        const onClearReply = vi.fn();
        const onBeginEditPreviousMessage = vi.fn();
        const lastEditableOwnEvent = textTimelineEvent();

        await act(async () => {
            root.render(
                createElement(Composer, {
                    roomId: "!room:example.com",
                    clientId: "client",
                    effectiveEmojiEntries: [],
                    emoticonMap: new Map(),
                    customGifResults: [],
                    replyingTo: null,
                    lastEditableOwnEvent,
                    onBeginEditPreviousMessage,
                    onClearReply,
                    onScrollToBottom: vi.fn(),
                }),
            );
        });

        const editor = container.querySelector<HTMLElement>('[data-testid="mock-editor"]');
        expect(editor).not.toBeNull();
        expect(editor?.getAttribute("data-value")).toBe("");

        await act(async () => {
            const event = keydown(editor!, "ArrowUp");
            expect(event.defaultPrevented).toBe(true);
        });

        expect(editor?.getAttribute("data-value")).toBe("");
        expect(onClearReply).toHaveBeenCalledTimes(1);
        expect(onBeginEditPreviousMessage).toHaveBeenCalledWith(lastEditableOwnEvent);
        expect(mockSendMessageEdit).not.toHaveBeenCalled();
    });

    it("does not start editing the previous message when the composer already has text", async () => {
        const onBeginEditPreviousMessage = vi.fn();
        await act(async () => {
            root.render(
                createElement(Composer, {
                    roomId: "!room:example.com",
                    clientId: "client",
                    effectiveEmojiEntries: [],
                    emoticonMap: new Map(),
                    customGifResults: [],
                    replyingTo: null,
                    lastEditableOwnEvent: textTimelineEvent(),
                    onBeginEditPreviousMessage,
                    onClearReply: vi.fn(),
                    onScrollToBottom: vi.fn(),
                }),
            );
        });

        const editor = container.querySelector<HTMLElement>('[data-testid="mock-editor"]');
        const typeButton = container.querySelector('[data-testid="type-message"]');
        expect(editor).not.toBeNull();
        expect(typeButton).not.toBeNull();

        await act(async () => {
            typeButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(editor?.getAttribute("data-value")).toBe("hello");

        await act(async () => {
            const event = keydown(editor!, "ArrowUp");
            expect(event.defaultPrevented).toBe(false);
        });

        expect(editor?.getAttribute("data-value")).toBe("hello");
        expect(onBeginEditPreviousMessage).not.toHaveBeenCalled();
    });

    it("focuses the active edit with ArrowUp when an edit is already open", async () => {
        const onClearReply = vi.fn();
        const onBeginEditPreviousMessage = vi.fn();
        const onFocusActiveEdit = vi.fn();
        const lastEditableOwnEvent = textTimelineEvent();

        await act(async () => {
            root.render(
                createElement(Composer, {
                    roomId: "!room:example.com",
                    clientId: "client",
                    effectiveEmojiEntries: [],
                    emoticonMap: new Map(),
                    customGifResults: [],
                    replyingTo: null,
                    editingEventId: "$editing:example.com",
                    lastEditableOwnEvent,
                    onBeginEditPreviousMessage,
                    onFocusActiveEdit,
                    onClearReply,
                    onScrollToBottom: vi.fn(),
                }),
            );
        });

        const editor = container.querySelector<HTMLElement>('[data-testid="mock-editor"]');
        expect(editor).not.toBeNull();

        await act(async () => {
            const event = keydown(editor!, "ArrowUp");
            expect(event.defaultPrevented).toBe(true);
        });

        expect(onFocusActiveEdit).toHaveBeenCalledWith("$editing:example.com");
        expect(onBeginEditPreviousMessage).not.toHaveBeenCalled();
        expect(onClearReply).not.toHaveBeenCalled();
    });

    it("treats a whitespace-only composer as empty for ArrowUp previous-message editing", async () => {
        const onClearReply = vi.fn();
        const onBeginEditPreviousMessage = vi.fn();
        const lastEditableOwnEvent = textTimelineEvent();

        await act(async () => {
            root.render(
                createElement(Composer, {
                    roomId: "!room:example.com",
                    clientId: "client",
                    effectiveEmojiEntries: [],
                    emoticonMap: new Map(),
                    customGifResults: [],
                    replyingTo: null,
                    lastEditableOwnEvent,
                    onBeginEditPreviousMessage,
                    onClearReply,
                    onScrollToBottom: vi.fn(),
                }),
            );
        });

        const editor = container.querySelector<HTMLElement>('[data-testid="mock-editor"]');
        const typeWhitespaceButton = container.querySelector('[data-testid="type-whitespace"]');
        expect(editor).not.toBeNull();
        expect(typeWhitespaceButton).not.toBeNull();

        await act(async () => {
            typeWhitespaceButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(editor?.getAttribute("data-value")).toBe("\n");

        await act(async () => {
            const event = keydown(editor!, "ArrowUp");
            expect(event.defaultPrevented).toBe(true);
        });

        expect(onClearReply).toHaveBeenCalledTimes(1);
        expect(onBeginEditPreviousMessage).toHaveBeenCalledWith(lastEditableOwnEvent);
    });
});
