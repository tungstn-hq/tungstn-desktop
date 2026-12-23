// @vitest-environment happy-dom
import { createElement, Fragment } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRoomStore } from "@/stores/room-store";
import { launchRoom } from "@/test/launch-fixtures";
import { ContextActionHost } from "@/features/context-actions";
import {
    cleanupComposerTestDom,
    Composer,
    type ComposerTestDom,
    customEmojiEntry,
    mockBanRoomUser,
    mockGetRoomMembers,
    mockJoinRoomByAddress,
    mockKickRoomUser,
    mockOpenTimeline,
    mockPreviewRoomByAddress,
    mockSendMessage,
    mockSendUploadedAttachment,
    roomAccessPreview,
    setupComposerTestDom,
    useJoinOperationStore,
} from "./composer-test-harness";

function setInputValue(input: HTMLInputElement, value: string) {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    descriptor?.set?.call(input, value);
    input.setSelectionRange(value.length, value.length);
    input.dispatchEvent(new InputEvent("input", {
        bubbles: true,
        inputType: "insertText",
        data: value,
    }));
}

function findSendButton(container: HTMLElement): HTMLButtonElement | null {
    return Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
        .find((button) => button.getAttribute("aria-label") === "Send" || button.getAttribute("aria-label") === "Sending") ?? null;
}

describe("Composer mentions", () => {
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
        vi.useRealTimers();
    });

    it("submits /leave from autocomplete and direct input without sending the queued file", async () => {
        const conversation = launchRoom({ client_id: "client", is_direct: true });
        useRoomStore.setState({ rooms: [{ ...conversation, client_id: "other" }, conversation] });
        await act(async () => root.render(createElement(Fragment, null, createElement(ContextActionHost), createElement(Composer, {
            roomId: conversation.room_id, clientId: conversation.client_id, effectiveEmojiEntries: [], emoticonMap: new Map(),
            customGifResults: [], replyingTo: null, onClearReply: vi.fn(), onScrollToBottom: vi.fn(),
        }))));
        const type = async (value: string) => act(async () => {
            const editor = container.querySelector<HTMLElement>('[data-testid="mock-editor"]')!;
            editor.textContent = value;
            editor.dispatchEvent(new Event("input", { bubbles: true }));
        });
        const command = () => container.querySelector<HTMLInputElement>('input[data-composer-slash-command-name="leave"]')!;
        const dialog = () => document.body.querySelector('[role="alertdialog"]');
        const cancel = () => Array.from(dialog()!.querySelectorAll("button")).find(b => b.textContent === "Cancel")!.click();
        await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="paste-attachment"]')!.click());
        await type("/lea");
        await act(async () => container.querySelector<HTMLButtonElement>("[data-composer-autocomplete-option]")!.click());
        expect(command().value.trim()).toBe("/leave");
        await act(async () => command().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
        expect(command()).toBeNull();
        await type("/leave extra");
        await act(async () => findSendButton(container)!.click());
        expect(dialog()).toBeNull();
        await act(async () => setInputValue(command(), "/leave"));
        await act(async () => command().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
        expect(dialog()?.textContent).toContain(`Leave ${conversation.display_name}?`);
        await act(async () => cancel());
        await type("/leave");
        await act(async () => findSendButton(container)!.click());
        expect(dialog()?.textContent).toContain(`Leave ${conversation.display_name}?`);
        expect(container.textContent).toContain("pasted.png");
        expect(mockSendMessage).not.toHaveBeenCalled();
        expect(mockSendUploadedAttachment).not.toHaveBeenCalled();
        await act(async () => cancel());
    });

    it("does not fetch room members on mount or plain sends", async () => {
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

        expect(mockGetRoomMembers).not.toHaveBeenCalled();

        const typeMessageButton = container.querySelector('[data-testid="type-message"]');
        const submitButton = container.querySelector('[data-testid="submit"]');
        expect(typeMessageButton).not.toBeNull();
        expect(submitButton).not.toBeNull();

        await act(async () => {
            typeMessageButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        await act(async () => {
            submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            await Promise.resolve();
        });

        expect(mockGetRoomMembers).not.toHaveBeenCalled();
        expect(mockSendMessage).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            "hello",
            null,
            null,
            [],
        );
    });

    it("sends dash-started Markdown lines as an unordered list formatted body", async () => {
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

        const typeListButton = container.querySelector('[data-testid="type-markdown-list"]');
        const submitButton = container.querySelector('[data-testid="submit"]');
        expect(typeListButton).not.toBeNull();
        expect(submitButton).not.toBeNull();

        await act(async () => {
            typeListButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        await act(async () => {
            submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            await Promise.resolve();
        });

        expect(mockSendMessage).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            "- one\n- two",
            "<ul><li>one</li><li>two</li></ul>",
            null,
            [],
        );
    });

    it("loads room members on send when the draft contains a raw Matrix ID mention", async () => {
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

        const typeMentionButton = container.querySelector('[data-testid="type-raw-mention"]');
        const submitButton = container.querySelector('[data-testid="submit"]');
        expect(typeMentionButton).not.toBeNull();
        expect(submitButton).not.toBeNull();

        await act(async () => {
            typeMentionButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        expect(mockGetRoomMembers).not.toHaveBeenCalled();

        await act(async () => {
            submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            await Promise.resolve();
        });

        expect(mockGetRoomMembers).toHaveBeenCalledWith("client", "!room:example.com");
        expect(mockSendMessage).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            "hi Dicky Smabers",
            "hi <a href=\"https://matrix.to/#/@bimmy:matrix.bimmy.org\">Dicky Smabers</a>",
            null,
            ["@bimmy:matrix.bimmy.org"],
        );
    });

    it("sends formatted mention payloads after accepting @ autocomplete", async () => {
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

        const setQueryButton = container.querySelector('[data-testid="set-query"]');
        const submitButton = container.querySelector('[data-testid="submit"]');

        expect(setQueryButton).not.toBeNull();
        expect(submitButton).not.toBeNull();

        await act(async () => {
            setQueryButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        await act(async () => {
            await Promise.resolve();
        });
        expect(mockGetRoomMembers).toHaveBeenCalledWith("client", "!room:example.com");

        const autocompleteOption = Array.from(container.querySelectorAll("button"))
            .find((button) => button.textContent?.includes("Dicky Smabers"));
        expect(autocompleteOption).not.toBeNull();

        await act(async () => {
            autocompleteOption?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        await act(async () => {
            submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(mockSendMessage).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            "Dicky Smabers",
            "<a href=\"https://matrix.to/#/@bimmy:matrix.bimmy.org\">Dicky Smabers</a>",
            null,
            ["@bimmy:matrix.bimmy.org"],
        );
    });

    it("seeds the Matrix ID parameter when accepting ignore slash command autocomplete", async () => {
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

        const setSlashCommandQueryButton = container.querySelector('[data-testid="set-slash-command-query"]');
        expect(setSlashCommandQueryButton).not.toBeNull();

        await act(async () => {
            setSlashCommandQueryButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        const ignoreOption = Array.from(container.querySelectorAll("[data-composer-autocomplete-option]"))
            .find((button) => button.textContent?.includes("ignore"));
        expect(ignoreOption).not.toBeNull();

        await act(async () => {
            ignoreOption?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(container.querySelector('[data-slash-command-input-root="ignore"]')).not.toBeNull();
        const userIdInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="userId"]');
        expect(userIdInput?.value).toBe("@");
        expect(userIdInput?.placeholder).toBe("Matrix MXID");
        expect(mockGetRoomMembers).toHaveBeenCalledWith("client", "!room:example.com");
    });

    it("fills the Matrix ID parameter from room-member autocomplete", async () => {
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

        const setSlashCommandQueryButton = container.querySelector('[data-testid="set-slash-command-query"]');
        expect(setSlashCommandQueryButton).not.toBeNull();

        await act(async () => {
            setSlashCommandQueryButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        const ignoreOption = Array.from(container.querySelectorAll("[data-composer-autocomplete-option]"))
            .find((button) => button.textContent?.includes("ignore"));
        expect(ignoreOption).not.toBeNull();

        await act(async () => {
            ignoreOption?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        await vi.waitFor(() => {
            expect(mockGetRoomMembers).toHaveBeenCalledWith("client", "!room:example.com");
            expect(Array.from(container.querySelectorAll("[data-composer-autocomplete-option]"))
                .some((button) => button.textContent?.includes("Dicky Smabers"))).toBe(true);
        });

        const memberOption = Array.from(container.querySelectorAll("[data-composer-autocomplete-option]"))
            .find((button) => button.textContent?.includes("Dicky Smabers"));
        expect(memberOption).not.toBeNull();

        await act(async () => {
            memberOption?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        await vi.waitFor(() => {
            const userIdInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="userId"]');
            expect(userIdInput?.value).toBe("@bimmy:matrix.bimmy.org");
        });
    });

    it("moves into the first parameter when accepting GIF slash command autocomplete", async () => {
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

        const setGifSlashCommandQueryButton = container.querySelector('[data-testid="set-gif-slash-command-query"]');
        expect(setGifSlashCommandQueryButton).not.toBeNull();

        await act(async () => {
            setGifSlashCommandQueryButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        const gifOption = Array.from(container.querySelectorAll("[data-composer-autocomplete-option]"))
            .find((button) => button.textContent?.includes("gif"));
        expect(gifOption).not.toBeNull();

        await act(async () => {
            gifOption?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(container.querySelector('[data-slash-command-input-root="gif"]')).not.toBeNull();
        const queryInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="query"]');
        expect(queryInput?.value).toBe("");
        expect(queryInput?.placeholder).toBe("search");
        expect(mockGetRoomMembers).not.toHaveBeenCalled();
    });

    it("moves into the first parameter when typing a full GIF slash command", async () => {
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

        const typeCompleteGifCommandButton = container.querySelector('[data-testid="type-complete-gif-slash-command"]');
        expect(typeCompleteGifCommandButton).not.toBeNull();

        await act(async () => {
            typeCompleteGifCommandButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        await act(async () => {
            await new Promise((resolve) => requestAnimationFrame(resolve));
        });

        expect(container.querySelector('[data-slash-command-input-root="gif"]')).not.toBeNull();
        const queryInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="query"]');
        expect(document.activeElement).toBe(queryInput);
        expect(queryInput?.placeholder).toBe("search");
        expect(mockGetRoomMembers).not.toHaveBeenCalled();
    });

    it("previews a valid join slash command in the compact preview strip above the composer", async () => {
        vi.useFakeTimers();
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

        const typeJoinButton = container.querySelector('[data-testid="type-join-command"]');
        expect(typeJoinButton).not.toBeNull();

        await act(async () => {
            typeJoinButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(250);
        });

        expect(mockPreviewRoomByAddress).toHaveBeenCalledWith("#room:example.org", "client");
        await vi.waitFor(() => {
            const chip = container.querySelector<HTMLElement>('[data-slash-command-param="roomAddress"]');
            const strip = container.querySelector<HTMLElement>('[data-composer-join-preview-strip="valid"]');
            const name = container.querySelector<HTMLElement>("[data-composer-join-preview-name]");
            expect(chip?.dataset.slashCommandParamPreview).toBe("valid");
            expect(strip).not.toBeNull();
            expect(name?.textContent).toBe("Preview Room");
        });
    });

    it("ignores stale join preview responses after the address changes", async () => {
        vi.useFakeTimers();
        let resolveFirst: (() => void) | null = null;
        let resolveSecond: (() => void) | null = null;
        mockPreviewRoomByAddress.mockImplementation((address: string, clientId?: string | null) => new Promise((resolve) => {
            if (address === "#first:example.org") {
                resolveFirst = () => resolve(roomAccessPreview({
                    client_id: clientId ?? "client",
                    address,
                    display_name: "First Room",
                }));
                return;
            }
            resolveSecond = () => resolve(roomAccessPreview({
                client_id: clientId ?? "client",
                address,
                display_name: "Second Room",
            }));
        }));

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

        const typeJoinButton = container.querySelector('[data-testid="type-join-command"]');
        expect(typeJoinButton).not.toBeNull();

        await act(async () => {
            typeJoinButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        const input = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="roomAddress"]');
        expect(input).not.toBeNull();

        await act(async () => {
            if (input) setInputValue(input, "#first:example.org");
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(250);
        });
        expect(mockPreviewRoomByAddress).toHaveBeenLastCalledWith("#first:example.org", "client");

        const latestInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="roomAddress"]');
        await act(async () => {
            if (latestInput) setInputValue(latestInput, "#second:example.org");
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(250);
        });
        expect(mockPreviewRoomByAddress).toHaveBeenLastCalledWith("#second:example.org", "client");

        await act(async () => {
            resolveFirst?.();
            await Promise.resolve();
        });
        expect(container.querySelector("[data-composer-join-preview-strip]")).toBeNull();

        await act(async () => {
            resolveSecond?.();
            await Promise.resolve();
        });
        await vi.waitFor(() => {
            expect(container.querySelector("[data-composer-join-preview-name]")?.textContent)
                .toBe("Second Room");
        });
    });

    it("clears and unlocks the composer immediately on /join submit without firing a redundant preview", async () => {
        vi.useFakeTimers();
        let resolveJoin: ((roomId: string) => void) | null = null;
        mockJoinRoomByAddress.mockImplementation(() => new Promise((resolve) => {
            resolveJoin = resolve;
        }));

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

        const typeJoinButton = container.querySelector('[data-testid="type-join-command"]');
        expect(typeJoinButton).not.toBeNull();

        await act(async () => {
            typeJoinButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        const joinPill = container.querySelector<HTMLButtonElement>('[data-composer-join-action="true"]');
        expect(joinPill?.textContent).toBe("Join");
        expect(joinPill?.disabled).toBe(false);

        await act(async () => {
            joinPill?.click();
            await Promise.resolve();
            await Promise.resolve();
        });

        // Composer clears and unlocks immediately while the join runs in useJoinOperationStore
        expect(mockPreviewRoomByAddress).not.toHaveBeenCalled();
        expect(mockJoinRoomByAddress).toHaveBeenCalledTimes(1);
        expect(mockJoinRoomByAddress).toHaveBeenCalledWith(
            "#room:example.org",
            "client",
            expect.any(String),
        );
        expect(container.querySelector('[data-slash-command-input-root="join"]')).toBeNull();
        expect(container.querySelector('[data-testid="mock-editor"]')?.getAttribute("data-value")).toBe("");
        expect(useJoinOperationStore.getState().jobs).toHaveLength(1);
        expect(useJoinOperationStore.getState().jobs[0]?.status).toBe("running");

        await act(async () => {
            resolveJoin?.("!joined:example.org");
            await Promise.resolve();
        });
    });

    it("refreshes the timeline when core sends without a live local echo", async () => {
        mockSendMessage.mockResolvedValueOnce("$event");
        const onScrollToBottom = vi.fn();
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
                    onScrollToBottom,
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
        await act(async () => {
            submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(mockOpenTimeline).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            { forceRefresh: true },
        );
        expect(onScrollToBottom).toHaveBeenCalledTimes(1);
    });

    it("sends formatted custom emoji payloads", async () => {
        await act(async () => {
            root.render(
                createElement(Composer, {
                    roomId: "!room:example.com",
                    clientId: "client",
                    effectiveEmojiEntries: [customEmojiEntry()],
                    emoticonMap: new Map([["tungstn", "file:///tmp/tungstn.webp"]]),
                    customGifResults: [],
                    replyingTo: null,
                    onClearReply: vi.fn(),
                    onScrollToBottom: vi.fn(),
                }),
            );
        });

        const typeCustomEmojiButton = container.querySelector('[data-testid="type-custom-emoji"]');
        const submitButton = container.querySelector('[data-testid="submit"]');

        expect(typeCustomEmojiButton).not.toBeNull();
        expect(submitButton).not.toBeNull();

        await act(async () => {
            typeCustomEmojiButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });
        await act(async () => {
            submitButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(mockSendMessage).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            "hello :tungstn:",
            "hello <img data-mx-emoticon=\"true\" src=\"mxc://example.com/tungstn\" alt=\":tungstn:\" title=\":tungstn:\" height=\"32\">",
            null,
            [],
        );
    });

    it("accepts custom emoji autocomplete without inserting a trailing space", async () => {
        await act(async () => {
            root.render(
                createElement(Composer, {
                    roomId: "!room:example.com",
                    clientId: "client",
                    effectiveEmojiEntries: [customEmojiEntry()],
                    emoticonMap: new Map([["tungstn", "file:///tmp/tungstn.webp"]]),
                    customGifResults: [],
                    replyingTo: null,
                    onClearReply: vi.fn(),
                    onScrollToBottom: vi.fn(),
                }),
            );
        });

        const setEmojiQueryButton = container.querySelector('[data-testid="set-emoji-query"]');
        const editor = container.querySelector('[data-testid="mock-editor"]');
        expect(setEmojiQueryButton).not.toBeNull();
        expect(editor).not.toBeNull();

        await act(async () => {
            setEmojiQueryButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        const autocompleteOption = Array.from(container.querySelectorAll("button"))
            .find((button) => button.textContent?.includes("tungstn"));
        expect(autocompleteOption).not.toBeNull();

        await act(async () => {
            autocompleteOption?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(editor?.getAttribute("data-value")).toBe(":tungstn:");
    });

    it("submits /kick and /ban slash commands through the room bridge", async () => {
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

        const type = async (value: string) => act(async () => {
            const editor = container.querySelector<HTMLElement>('[data-testid="mock-editor"]')!;
            editor.textContent = value;
            editor.dispatchEvent(new Event("input", { bubbles: true }));
        });

        await type("/kick @bimmy:matrix.bimmy.org spamming");
        expect(container.querySelector('[data-slash-command-input-root="kick"]')).not.toBeNull();
        await act(async () => {
            findSendButton(container)?.click();
            await Promise.resolve();
        });

        expect(mockKickRoomUser).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            "@bimmy:matrix.bimmy.org",
            "spamming",
        );
        expect(mockSendMessage).not.toHaveBeenCalled();
        expect(container.querySelector('[data-testid="mock-editor"]')?.getAttribute("data-value")).toBe("");

        await type("/ban @bimmy:matrix.bimmy.org");
        expect(container.querySelector('[data-slash-command-input-root="ban"]')).not.toBeNull();
        await act(async () => {
            findSendButton(container)?.click();
            await Promise.resolve();
        });

        expect(mockBanRoomUser).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            "@bimmy:matrix.bimmy.org",
            null,
        );
        expect(mockSendMessage).not.toHaveBeenCalled();
        expect(container.querySelector('[data-testid="mock-editor"]')?.getAttribute("data-value")).toBe("");
    });

    it("submits /me as an emote message with formatted HTML, mentions, reply clearing, and scroll to bottom", async () => {
        const onClearReply = vi.fn();
        const onScrollToBottom = vi.fn();
        await act(async () => {
            root.render(
                createElement(Composer, {
                    roomId: "!room:example.com",
                    clientId: "client",
                    effectiveEmojiEntries: [],
                    emoticonMap: new Map(),
                    customGifResults: [],
                    replyingTo: {
                        remote_event_id: "$reply-target",
                        sender_id: "@other:example.com",
                        sender_name: "Other",
                    },
                    onClearReply,
                    onScrollToBottom,
                }),
            );
        });

        await act(async () => {
            const editor = container.querySelector<HTMLElement>('[data-testid="mock-editor"]')!;
            editor.textContent = "/me waves at @bimmy:matrix.bimmy.org **happily**";
            editor.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(container.querySelector('[data-slash-command-input-root="me"]')).not.toBeNull();

        await act(async () => {
            findSendButton(container)?.click();
            await Promise.resolve();
        });

        expect(mockGetRoomMembers).toHaveBeenCalledWith("client", "!room:example.com");
        expect(mockSendMessage).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            "waves at Dicky Smabers **happily**",
            'waves at <a href="https://matrix.to/#/@bimmy:matrix.bimmy.org">Dicky Smabers</a> <strong>happily</strong>',
            "$reply-target",
            ["@bimmy:matrix.bimmy.org"],
            true,
        );
        expect(onClearReply).toHaveBeenCalledTimes(1);
        expect(onScrollToBottom).toHaveBeenCalledTimes(1);
        expect(container.querySelector('[data-testid="mock-editor"]')?.getAttribute("data-value")).toBe("");
    });

    it("filters /kick and /ban from slash command autocomplete based on room permissions", async () => {
        const basePermissions = {
            can_ban: false,
            can_change_roles: false,
            can_change_visibility: false,
            can_edit_avatar: false,
            can_edit_children: false,
            can_edit_emoticons: false,
            can_edit_name: false,
            can_edit_topic: false,
            can_enable_e2ee: false,
            can_invite: false,
            can_kick: false,
            can_redact_others: false,
            can_send_message: true,
            can_upgrade_room: false,
        };
        const renderWithPermissions = (permissions: typeof basePermissions) => act(async () => {
            root.render(
                createElement(Composer, {
                    roomId: "!room:example.com",
                    clientId: "client",
                    permissions,
                    effectiveEmojiEntries: [],
                    emoticonMap: new Map(),
                    customGifResults: [],
                    replyingTo: null,
                    onClearReply: vi.fn(),
                    onScrollToBottom: vi.fn(),
                }),
            );
        });

        await renderWithPermissions(basePermissions);
        await act(async () => {
            const editor = container.querySelector<HTMLElement>('[data-testid="mock-editor"]')!;
            editor.textContent = "/";
            editor.dispatchEvent(new Event("input", { bubbles: true }));
        });

        const restrictedText = Array.from(container.querySelectorAll("[data-composer-autocomplete-option]"))
            .map((button) => button.textContent ?? "");
        expect(restrictedText.some((label) => label.includes("/kick"))).toBe(false);
        expect(restrictedText.some((label) => label.includes("/ban"))).toBe(false);
        expect(restrictedText.some((label) => label.includes("/me"))).toBe(true);

        await renderWithPermissions({ ...basePermissions, can_kick: true, can_ban: true });
        const allowedText = Array.from(container.querySelectorAll("[data-composer-autocomplete-option]"))
            .map((button) => button.textContent ?? "");
        expect(allowedText.some((label) => label.includes("/kick"))).toBe(true);
        expect(allowedText.some((label) => label.includes("/ban"))).toBe(true);

        // Typing /ban when can_ban is false must not hijack into /ban chip mode (e.g. typing /banana).
        await renderWithPermissions(basePermissions);
        await act(async () => {
            const editor = container.querySelector<HTMLElement>('[data-testid="mock-editor"]')!;
            editor.textContent = "/ban";
            editor.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(container.querySelector('[data-slash-command-input-root="ban"]')).toBeNull();
        expect(container.querySelector('[data-testid="mock-editor"]')?.getAttribute("data-value")).toBe("/ban");
    });

    it("executes multiline /kick, /ban, and /me commands without leaking them as plain text", async () => {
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

        const typeAndSubmit = async (draft: string) => {
            await act(async () => {
                const editor = container.querySelector<HTMLElement>('[data-testid="mock-editor"]')!;
                editor.textContent = draft;
                editor.dispatchEvent(new Event("input", { bubbles: true }));
            });
            await act(async () => {
                findSendButton(container)?.click();
                await Promise.resolve();
            });
        };

        await typeAndSubmit("/kick @bimmy:matrix.bimmy.org line 1\nline 2");
        expect(mockKickRoomUser).toHaveBeenCalledWith("client", "!room:example.com", "@bimmy:matrix.bimmy.org", "line 1\nline 2");
        expect(mockSendMessage).not.toHaveBeenCalled();

        await typeAndSubmit("/ban @bimmy:matrix.bimmy.org\nspamming");
        expect(mockBanRoomUser).toHaveBeenCalledWith("client", "!room:example.com", "@bimmy:matrix.bimmy.org", "spamming");
        expect(mockSendMessage).not.toHaveBeenCalled();

        await typeAndSubmit("/me dances\nand sings");
        expect(mockSendMessage).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            "dances\nand sings",
            null,
            null,
            [],
            true,
        );
    });

});
