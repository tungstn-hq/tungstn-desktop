// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useClientStore } from "@/stores/client-store";
import { buildEffectiveEmoticonEntries } from "../emoticons/room-emoticon-utils";
import {
    cleanupEventTileFixture,
    createEventTileFixture,
    customEmojiPack,
    renderEventTile,
    sharedProps,
    textEvent,
    type EventTileFixture,
} from "./event-tile-test-harness";

describe("EventTile inline editing", () => {
    let fixture: EventTileFixture;

    beforeEach(() => {
        fixture = createEventTileFixture();
    });

    afterEach(async () => {
        await cleanupEventTileFixture(fixture);
    });

    it("renders the active edited message as an inline editor", async () => {
        const event = textEvent({ id: "$edit", body: "before" });
        const onSaveEdit = vi.fn().mockResolvedValue(undefined);

        await act(async () => {
            renderEventTile(fixture.root, {
                event,
                sharedProps: sharedProps({
                    editingEventId: "$edit",
                    editMentionLabelMap: new Map([["@bob:example.com", "Bob"]]),
                    onCancelEdit: vi.fn(),
                    onSaveEdit,
                }),
            });
        });

        const tile = fixture.container.querySelector<HTMLElement>("li.mx_EventTile");
        expect(tile).not.toBeNull();
        expect(tile?.className).toContain("bg-accent/35");
        expect(tile?.className).not.toContain("ring-primary/25");
        expect(tile?.querySelector("[data-inline-message-edit]")).not.toBeNull();
        expect(tile?.querySelector(".mx_EventTile_body")?.textContent).toContain("before");
        expect(tile?.querySelector('button[title="React with 👍"]')).toBeNull();
        expect(tile?.querySelector(".mx_EventTile_footer")).toBeNull();

        const editor = tile?.querySelector<HTMLElement>('[data-command-target="composer-input"]');
        const saveButton = tile?.querySelector<HTMLButtonElement>('[data-testid="inline-message-edit-save"]');
        expect(editor).not.toBeNull();
        expect(saveButton).not.toBeNull();

        await act(async () => {
            editor!.textContent = "after @bob:example.com";
            editor!.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await act(async () => {
            saveButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(onSaveEdit).toHaveBeenCalledWith(event, "after @bob:example.com");
    });

    it("shows inline edit autocomplete suggestions from room emoji packs", async () => {
        const event = textEvent({ id: "$autocomplete", body: ":smi" });

        await act(async () => {
            renderEventTile(fixture.root, {
                event,
                sharedProps: sharedProps({
                    editingEventId: "$autocomplete",
                    editEmojiEntries: buildEffectiveEmoticonEntries([customEmojiPack()]),
                    onCancelEdit: vi.fn(),
                    onSaveEdit: vi.fn().mockResolvedValue(undefined),
                }),
            });
        });

        const option = Array.from(
            fixture.container.querySelectorAll<HTMLButtonElement>("[data-composer-autocomplete-option]"),
        ).find((button) => button.textContent?.includes(":smilecat:"));
        expect(option).not.toBeNull();
    });

    it("opens the inline edit emoji picker and inserts the selected emoji", async () => {
        const event = textEvent({ id: "$emoji-picker", body: "before" });

        await act(async () => {
            renderEventTile(fixture.root, {
                event,
                sharedProps: sharedProps({
                    editingEventId: "$emoji-picker",
                    onCancelEdit: vi.fn(),
                    onSaveEdit: vi.fn().mockResolvedValue(undefined),
                }),
            });
        });

        const emojiButton = fixture.container.querySelector<HTMLButtonElement>('button[aria-label="Emoji picker"]');
        expect(emojiButton).not.toBeNull();

        await act(async () => {
            emojiButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        const picker = fixture.container.querySelector<HTMLButtonElement>('[data-testid="mock-emoji-picker"]');
        expect(picker).not.toBeNull();

        await act(async () => {
            picker?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        const editor = fixture.container.querySelector<HTMLElement>('[data-command-target="composer-input"]');
        expect(editor?.textContent).toContain("😀");
    });

    it("cancels inline editing with Escape", async () => {
        const event = textEvent({ id: "$escape", body: "before" });
        const onCancelEdit = vi.fn();

        const renderEditingState = (editingEventId: string | null) => {
            renderEventTile(fixture.root, {
                event,
                sharedProps: sharedProps({
                    editingEventId,
                    onCancelEdit,
                    onSaveEdit: vi.fn().mockResolvedValue(undefined),
                }),
            });
        };

        await act(async () => {
            renderEditingState("$escape");
        });

        const tile = fixture.container.querySelector<HTMLElement>("li.mx_EventTile");
        const editor = fixture.container.querySelector<HTMLElement>('[data-command-target="composer-input"]');
        expect(tile).not.toBeNull();
        expect(editor).not.toBeNull();

        await act(async () => {
            tile?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            editor?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
            const event = new KeyboardEvent("keydown", {
                key: "Escape",
                bubbles: true,
                cancelable: true,
            });
            editor?.dispatchEvent(event);
            expect(event.defaultPrevented).toBe(true);
        });

        expect(onCancelEdit).toHaveBeenCalledTimes(1);

        await act(async () => {
            renderEditingState(null);
        });

        expect(fixture.container.querySelector('button[title="React with 👍"]')).toBeNull();
    });

    it("shows hover edit for own synced text messages and opens the inline editor path", async () => {
        useClientStore.setState({
            myProfile: {
                user_id: "@alice:example.com",
                device_id: null,
                display_name: "Alice",
                avatar_url: null,
                profile_status: null,
                profile_bio: null,
                username_style: null,
                username_style_state: "absent",
                banner_url: null,
                member_card_background: null,
                member_card_background_state: "absent",
            },
        });
        const event = textEvent({ id: "$edit-hover", body: "before" });
        const onBeginEdit = vi.fn();
        const onSaveEdit = vi.fn().mockResolvedValue(undefined);

        const renderEditingState = (editingEventId: string | null) => {
            renderEventTile(fixture.root, {
                event,
                sharedProps: sharedProps({
                    editingEventId,
                    onBeginEdit,
                    onCancelEdit: vi.fn(),
                    onSaveEdit,
                }),
            });
        };

        await act(async () => {
            renderEditingState(null);
        });

        const tile = fixture.container.querySelector<HTMLElement>("li.mx_EventTile");
        await act(async () => {
            tile?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        });

        const editButton = Array.from(fixture.container.querySelectorAll<HTMLButtonElement>("button"))
            .find((button) => button.getAttribute("aria-label") === "Edit message");
        expect(editButton).toBeTruthy();

        await act(async () => {
            editButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(onBeginEdit).toHaveBeenCalledWith(event);

        await act(async () => {
            renderEditingState("$edit-hover");
        });

        expect(fixture.container.querySelector("[data-inline-message-edit]")).not.toBeNull();
    });

    it("does not show hover edit for other users even when the message can be redacted", async () => {
        useClientStore.setState({
            myProfile: {
                user_id: "@alice:example.com",
                device_id: null,
                display_name: "Alice",
                avatar_url: null,
                profile_status: null,
                profile_bio: null,
                username_style: null,
                username_style_state: "absent",
                banner_url: null,
                member_card_background: null,
                member_card_background_state: "absent",
            },
        });
        const event = textEvent({
            id: "$other-user",
            senderId: "@bob:example.com",
            senderName: "Bob",
        });

        await act(async () => {
            renderEventTile(fixture.root, {
                event,
                sharedProps: sharedProps({ canRedactOthers: true }),
            });
        });

        const tile = fixture.container.querySelector<HTMLElement>("li.mx_EventTile");
        await act(async () => {
            tile?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        });

        expect(Array.from(fixture.container.querySelectorAll("button")).some((button) =>
            button.getAttribute("aria-label") === "Edit message",
        )).toBe(false);
        expect(Array.from(fixture.container.querySelectorAll("button")).some((button) =>
            button.getAttribute("aria-label") === "Delete message (Shift+click to skip confirmation)",
        )).toBe(true);
    });

    it("does not show hover edit for redacted local failed or replacement events", async () => {
        useClientStore.setState({
            myProfile: {
                user_id: "@alice:example.com",
                device_id: null,
                display_name: "Alice",
                avatar_url: null,
                profile_status: null,
                profile_bio: null,
                username_style: null,
                username_style_state: "absent",
                banner_url: null,
                member_card_background: null,
                member_card_background_state: "absent",
            },
        });

        const cases = [
            textEvent({ id: "$redacted-edit", contentType: "Redacted" }),
            textEvent({ id: "txn-local", remoteEventId: null, isRemote: false }),
            textEvent({
                id: "$failed",
                localSendState: { Error: { message: "Failed" } },
                status: { Error: { message: "Failed" } },
            }),
            textEvent({
                id: "$replacement",
                rawJson: {
                    type: "m.room.message",
                    content: {
                        "m.relates_to": {
                            rel_type: "m.replace",
                            event_id: "$original",
                        },
                    },
                },
            }),
        ];

        for (const event of cases) {
            await act(async () => {
                renderEventTile(fixture.root, { event });
            });

            const tile = fixture.container.querySelector<HTMLElement>("li");
            await act(async () => {
                tile?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            });

            expect(Array.from(fixture.container.querySelectorAll("button")).some((button) =>
                button.getAttribute("aria-label") === "Edit message",
            )).toBe(false);
        }
    });
});
