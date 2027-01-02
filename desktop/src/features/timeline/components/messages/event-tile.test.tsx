// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TimelineEventData } from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { useTimelineStore } from "@/features/timeline/state/timeline-store";
import { projectThreadRoots } from "../chat/thread-room-projection";
import { sharedPropsEqualForTile } from "./event-tile-model";
import {
    cleanupEventTileFixture,
    createEventTileFixture,
    directChild,
    renderEventTile,
    sharedProps,
    textEvent,
    type EventTileFixture,
} from "./event-tile-test-harness";

const roomBridgeMocks = vi.hoisted(() => ({
    getTimelineEventRawJson: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/core/bridge/rooms")>()),
    getTimelineEventRawJson: roomBridgeMocks.getTimelineEventRawJson,
}));

function mockElectronClipboardWriteText() {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, "electronAPI", {
        configurable: true,
        value: { writeClipboardText: writeText },
    });
    return writeText;
}

describe("EventTile DOM structure", () => {
    let fixture: EventTileFixture;

    beforeEach(() => {
        fixture = createEventTileFixture();
    });

    afterEach(async () => {
        await cleanupEventTileFixture(fixture);
        Reflect.deleteProperty(window, "electronAPI");
    });

    it("renders a room timeline event as the list item with Element-style child slots", async () => {
        const event = textEvent({
            id: "$event",
            reactions: [{
                key: "👍",
                count: 1,
                senders: ["@bob:example.com"],
                includes_self: false,
            }],
        });

        await act(async () => {
            renderEventTile(fixture.root, { event });
        });

        const tile = fixture.container.querySelector<HTMLElement>("li.mx_EventTile");
        expect(tile).not.toBeNull();
        expect(tile?.parentElement?.tagName).toBe("OL");
        expect(tile?.getAttribute("tabindex")).toBe("-1");
        expect(tile?.dataset.scrollTokens?.split(",")).toEqual(["$event", "timeline:$event"]);
        expect(tile?.dataset.layout).toBe("group");
        expect(tile?.dataset.eventId).toBe("$event");
        expect(tile?.dataset.timelineFullyReadMarkerEvent).toBe("true");
        expect(tile?.dataset.timelineReadReceiptEvent).toBe("true");

        const senderDetails = directChild(tile!, ".mx_EventTile_senderDetails");
        expect(senderDetails).not.toBeNull();
        expect(senderDetails?.className).toContain("items-baseline");
        expect(senderDetails?.querySelector(".mx_SenderProfile")?.tagName).toBe("BUTTON");
        expect(senderDetails?.querySelector(".mx_MessageTimestamp")?.textContent).toContain("14/11/23");
        expect(directChild(tile!, ".mx_EventTile_avatar")).not.toBeNull();
        expect(directChild(tile!, ".mx_EventTile_line")).not.toBeNull();
        expect(directChild(tile!, ".mx_EventTile_footer")).not.toBeNull();
        expect(directChild(tile!, ".mx_ReadReceiptGroup")).not.toBeNull();
        expect(tile?.querySelector(".mx_EventTile_line .mx_EventTile_body")?.textContent).toContain("Hello timeline");
        expect(tile?.querySelector(".mx_EventTile_line .mx_MessageTimestamp")).toBeNull();
    });

    it("shows the latest thread reply and opens the root from a grouped message", async () => {
        const onOpenThread = vi.fn();
        const event = textEvent({ id: "$root", body: "Release schedule" });
        const latest = textEvent({ id: "$first", body: "Friday works", senderName: "Jules" });
        const render = (count: number, reply: TimelineEventData) => act(async () => renderEventTile(fixture.root, {
            event, showSender: false, sharedProps: sharedProps({
                onOpenThread, threadCards: new Map([["$root", { count, latest: reply }]]),
            }),
        }));
        await render(1, latest);
        const card = fixture.container.querySelector<HTMLButtonElement>("[data-thread-card]")!;
        expect(card.textContent).toContain("Release schedule");
        expect(card.textContent).toContain("Friday works");
        expect(card.textContent).toContain("Jules");
        expect(fixture.container.querySelector(".mx_EventTile_avatar [data-slot=avatar]")).toBeTruthy();
        await act(async () => card.click());
        expect(onOpenThread).toHaveBeenCalledWith("$root", card);
        await render(2, textEvent({ id: "$second", body: "See you there", senderName: "Ari" }));
        expect(card.textContent).toContain("See you there");
        expect(card.textContent).toContain("Ari");
        expect(card.textContent).not.toContain("Friday works");
    });

    it("renders a subtle unread/mention dot on an in-window thread card and never replaces a retained reply with its root", async () => {
        const onOpenThread = vi.fn();
        const ordinary = textEvent({ id: "$reply", replyToEventId: "$fallback" });
        const props = sharedProps({ onOpenThread });
        const button = () => fixture.container.querySelector<HTMLButtonElement>("[data-thread-card]");

        await act(async () => renderEventTile(fixture.root, { event: ordinary, sharedProps: props }));
        expect(button()).toBeNull();

        const root = textEvent({ id: "$root", senderName: "Vicky", body: "Original thread message" });
        const latest = textEvent({ id: "$latest", senderName: "Henk", body: "Peer reply" });
        await act(async () => renderEventTile(fixture.root, {
            event: root,
            sharedProps: sharedProps({
                onOpenThread,
                threadCards: new Map([["$root", { count: 2, latest, hasUnread: true, hasMention: false }]]),
            }),
        }));
        expect(button()?.dataset.threadUnread).toBe("true");
        expect(fixture.container.querySelector("[data-thread-card-unread-dot]")?.getAttribute("data-mention")).toBeNull();

        await act(async () => renderEventTile(fixture.root, {
            event: root,
            sharedProps: sharedProps({
                onOpenThread,
                threadCards: new Map([["$root", { count: 2, latest, hasUnread: true, hasMention: true }]]),
            }),
        }));
        expect(fixture.container.querySelector("[data-thread-card-unread-dot]")?.getAttribute("data-mention")).toBe("true");

        // If a focused/retained reply renders in the main timeline, it displays itself (no root duplication).
        const reply = {
            ...textEvent({ id: "$reply", senderName: "Henk", body: "Peer reply", replyToEventId: "$offscreen" }),
            thread_root_event_id: "$offscreen",
            reply_details: { state: "Ready", event: root } as const,
        };
        const { cards } = projectThreadRoots(
            [{ type: "Event", event: reply }],
            new Set(),
            "$reply",
            new Set(),
            null,
            undefined,
            new Map([["$offscreen", { count: 5, latest: reply }]]),
        );
        await act(async () => renderEventTile(fixture.root, {
            event: reply,
            repliedToEvent: root,
            sharedProps: { ...props, threadCards: cards },
        }));
        const tile = fixture.container.querySelector("li.mx_EventTile")!;
        expect(tile.querySelector(".mx_EventTile_senderDetails")?.textContent).toContain("Henk");
        expect(tile.querySelector(".mx_EventTile_body")?.textContent).toBe("Peer reply");
        const trigger = button();
        expect(trigger?.textContent).toContain("5 Messages");
        await act(async () => trigger!.click());
        expect(onOpenThread).toHaveBeenCalledWith("$offscreen", trigger);
    });

    it("binds Start thread, Reply in thread and ordinary Reply to their selected events (T3)", async () => {
        const onOpenThread = vi.fn();
        const onReply = vi.fn();
        const props = sharedProps({ onOpenThread, onReply });
        const button = (name: string) => fixture.container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
        const root = textEvent({ id: "$root" });
        await act(async () => renderEventTile(fixture.root, { event: root, sharedProps: props }));
        const start = button("Start thread")!;
        await act(async () => { start.focus(); start.click(); });
        expect(onOpenThread).toHaveBeenLastCalledWith("$root", start, { reply: null });

        const reply = { ...textEvent({ id: "$reply", replyToEventId: "$previous" }), thread_root_event_id: "$root" };
        await act(async () => renderEventTile(fixture.root, { event: reply, sharedProps: props }));
        const inThread = button("Reply in thread")!;
        await act(async () => inThread.click());
        expect(onOpenThread).toHaveBeenLastCalledWith("$root", inThread, { reply });
        await act(async () => button("Reply")!.click());
        expect(onReply).toHaveBeenCalledWith(reply);
        await act(async () => renderEventTile(fixture.root, { event: reply, sharedProps: sharedProps({ onReply }) }));
        expect(button("Start thread")).toBeNull();
        expect(button("Reply in thread")).toBeNull();
    });

    it("allows starting a thread on an Emote event", async () => {
        const onOpenThread = vi.fn();
        const emoteEvent: TimelineEventData = {
            ...textEvent({ id: "$emote-root" }),
            content: {
                type: "Emote",
                body: "waves",
                formatted_body: null,
            },
        };

        await act(async () => {
            renderEventTile(fixture.root, {
                event: emoteEvent,
                sharedProps: sharedProps({ onOpenThread }),
            });
        });

        const start = fixture.container.querySelector<HTMLButtonElement>('button[aria-label="Start thread"]');
        expect(start).not.toBeNull();
        await act(async () => {
            start?.click();
        });
        expect(onOpenThread).toHaveBeenLastCalledWith("$emote-root", start, { reply: null });
    });

    it("renders and follows the fallback quote inline when thread controls are disabled (T3)", async () => {
        const onScrollToReply = vi.fn();
        const previous = textEvent({ id: "$previous", body: "Previous message in A" });
        const reply = { ...textEvent({ id: "$next", body: "Next message in A", replyToEventId: "$previous" }),
            thread_root_event_id: "$original" };
        await act(async () => renderEventTile(fixture.root, { event: reply, repliedToEvent: previous,
            sharedProps: sharedProps({ onScrollToReply }) }));
        const quote = fixture.container.querySelector<HTMLButtonElement>(".mx_EventTile_replyLine button");
        expect(quote?.textContent).toContain("Previous message in A");
        expect(fixture.container.querySelector(".mx_EventTile_line")?.textContent).toContain("Next message in A");
        expect(fixture.container.textContent).not.toContain("View thread");
        await act(async () => quote!.click());
        expect(onScrollToReply).toHaveBeenCalledWith("$previous");
    });

    it("marks the current user's own synced event for fully-read only", async () => {
        useClientStore.setState({
            myProfile: {
                user_id: "@alice:example.com",
                device_id: "DEVICE",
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
        const event = textEvent({ id: "$event", senderId: "@alice:example.com" });

        await act(async () => {
            renderEventTile(fixture.root, { event });
        });

        const tile = fixture.container.querySelector<HTMLElement>("li.mx_EventTile");
        expect(tile?.dataset.timelineFullyReadMarkerEvent).toBe("true");
        expect(tile?.dataset.timelineReadReceiptEvent).toBeUndefined();
    });

    it("highlights explicit self mentions and clears the state when the mention is removed", async () => {
        useClientStore.setState({
            myProfile: {
                user_id: "@alice:example.com", device_id: "DEVICE", display_name: "Alice",
                avatar_url: null, profile_status: null, profile_bio: null, username_style: null, username_style_state: "absent",
                banner_url: null,
                member_card_background: null,
                member_card_background_state: "absent",
            },
        });
        const event = {
            ...textEvent({ id: "$mention", senderId: "@bob:example.com" }),
            mentioned_user_ids: ["@alice:example.com"],
        };
        await act(async () => { renderEventTile(fixture.root, { event }); });
        expect(fixture.container.querySelector("li")?.dataset.selfMention).toBe("true");
        await act(async () => {
            renderEventTile(fixture.root, { event: { ...event, mentioned_user_ids: ["@someone:example.com"] } });
        });
        expect(fixture.container.querySelector("li")?.hasAttribute("data-self-mention")).toBe(false);
    });

    it("renders reply previews as a quoted row before the sender row", async () => {
        const event = textEvent({ id: "$event", replyToEventId: "$reply" });
        const repliedToEvent = textEvent({
            id: "$reply",
            senderId: "@dicky:example.com",
            senderName: "Dicky Smabers",
            body: "\"dan kost me dat 18k ofzo, aan advocaat kosten en weetik het wat, maar dan geef ik die liever aan jou\"",
        });

        await act(async () => {
            renderEventTile(fixture.root, { event, repliedToEvent });
        });

        const tile = fixture.container.querySelector<HTMLElement>("li.mx_EventTile");
        const replyLine = directChild(tile!, ".mx_EventTile_replyLine");
        const senderDetails = directChild(tile!, ".mx_EventTile_senderDetails");
        const messageLine = directChild(tile!, ".mx_EventTile_line");
        expect(replyLine).not.toBeNull();
        expect(senderDetails).not.toBeNull();
        expect(replyLine?.textContent).toContain("Dicky Smabers");
        expect(replyLine?.textContent).toContain("dan kost me dat 18k");
        expect(messageLine?.textContent).not.toContain("dan kost me dat 18k");

        const children = Array.from(tile!.children);
        expect(children.indexOf(replyLine!)).toBeLessThan(children.indexOf(senderDetails!));
        expect(replyLine?.querySelector("button")?.className).toContain("w-full");
    });

    it("keeps redacted events in the same tile shell", async () => {
        const event = textEvent({ id: "$redacted", contentType: "Redacted" });

        await act(async () => {
            renderEventTile(fixture.root, { event });
        });

        const tile = fixture.container.querySelector<HTMLElement>("li.mx_EventTile_redacted");
        expect(tile).not.toBeNull();
        expect(directChild(tile!, ".mx_EventTile_avatar")).not.toBeNull();
        expect(directChild(tile!, ".mx_EventTile_line")).not.toBeNull();
        expect(tile?.querySelector(".mx_EventTile_body")?.textContent).toContain("Message deleted");
    });

    it("mounts message actions only while active", async () => {
        const event = textEvent({ id: "$actions" });
        const props = sharedProps();

        await act(async () => {
            renderEventTile(fixture.root, { event, sharedProps: props });
        });

        const reactionButtonSelector = 'button[title="React with 👍"]';
        expect(fixture.container.querySelector(reactionButtonSelector)).toBeNull();

        const tile = fixture.container.querySelector<HTMLElement>("li.mx_EventTile");
        await act(async () => {
            tile?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        });
        expect(fixture.container.querySelector(reactionButtonSelector)).not.toBeNull();

        const reactionButton = fixture.container.querySelector<HTMLButtonElement>(reactionButtonSelector)!;
        await act(async () => { reactionButton.focus(); });
        await act(async () => {
            tile?.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
        });
        expect(document.activeElement).toBe(reactionButton);
        expect(reactionButton.isConnected).toBe(true);

        await act(async () => { reactionButton.blur(); });
        await act(async () => {
            tile?.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
        });
        expect(fixture.container.querySelector(reactionButtonSelector)).toBeNull();

        await act(async () => {
            renderEventTile(fixture.root, { event, isPickerOpen: true, sharedProps: props });
        });
        expect(fixture.container.querySelector(reactionButtonSelector)).not.toBeNull();
    });

    it("copies developer JSON for event types without Matrix quick actions", async () => {
        const writeText = mockElectronClipboardWriteText();
        const stateRawJson = {
            type: "m.room.topic",
            state_key: "",
            content: { topic: "Operations" },
        };
        const redactedRawJson = {
            type: "m.room.redaction",
            redacts: "$removed",
            content: {},
        };
        const rtcRawJson = {
            type: "io.element.call.notify",
            content: { "m.call.intent": "m.video" },
        };
        const events: Array<[TimelineEventData, unknown]> = [
            [{
                ...textEvent({ id: "$state" }),
                content: {
                    type: "State",
                    state_type: "m.room.topic",
                    description: "Room topic changed",
                },
            } as TimelineEventData, stateRawJson],
            [textEvent({
                id: "$redacted",
                contentType: "Redacted",
            }), redactedRawJson],
            [{
                ...textEvent({ id: "$rtc" }),
                content: {
                    type: "RtcNotification",
                    call_intent: "video",
                    declined_by_user_ids: [],
                },
            } as TimelineEventData, rtcRawJson],
        ];

        for (const [event, expectedJson] of events) {
            writeText.mockClear();
            roomBridgeMocks.getTimelineEventRawJson.mockResolvedValueOnce(expectedJson);

            await act(async () => {
                renderEventTile(fixture.root, {
                    event,
                    sharedProps: sharedProps({ showStateEvents: true }),
                });
            });

            const tile = fixture.container.querySelector<HTMLElement>("li.mx_EventTile");
            await act(async () => {
                tile?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            });

            const copyJsonButton = Array.from(fixture.container.querySelectorAll("button"))
                .find((button) => button.getAttribute("aria-label") === "Copy event JSON");
            expect(copyJsonButton).not.toBeNull();

            await act(async () => {
                copyJsonButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
                await Promise.resolve();
                await Promise.resolve();
            });

            expect(writeText).toHaveBeenCalledWith(JSON.stringify(expectedJson, null, 2));
        }
    });

    it("does not keep message actions mounted when pointer-click focus remains on the tile", async () => {
        const event = textEvent({ id: "$pointer-focus" });

        await act(async () => {
            renderEventTile(fixture.root, { event, sharedProps: sharedProps() });
        });

        const reactionButtonSelector = 'button[title="React with 👍"]';
        const tile = fixture.container.querySelector<HTMLElement>("li.mx_EventTile");
        expect(tile).not.toBeNull();

        await act(async () => {
            tile?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            tile?.dispatchEvent(new Event("pointerdown", { bubbles: true }));
            tile?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
            tile?.dispatchEvent(new Event("pointerup", { bubbles: true }));
            tile?.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
        });

        expect(fixture.container.querySelector(reactionButtonSelector)).toBeNull();
    });

    it("keeps message actions available for keyboard focus inside the tile", async () => {
        const event = textEvent({ id: "$keyboard-focus" });

        await act(async () => {
            renderEventTile(fixture.root, { event, sharedProps: sharedProps() });
        });

        const reactionButtonSelector = 'button[title="React with 👍"]';
        const senderButton = fixture.container.querySelector<HTMLButtonElement>(".mx_SenderProfile");
        expect(senderButton).not.toBeNull();

        await act(async () => {
            senderButton?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
        });

        expect(fixture.container.querySelector(reactionButtonSelector)).not.toBeNull();
    });

    it("allows retrying and discarding a failed local file echo", async () => {
        useClientStore.setState({
            myProfile: {
                user_id: "@alice:example.com",
                device_id: "DEVICE",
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
        const retryLocalMessage = vi.fn().mockResolvedValue(true);
        const discardLocalMessage = vi.fn().mockResolvedValue(true);
        const previousRetryLocalMessage = useTimelineStore.getState().retryLocalMessage;
        const previousDiscardLocalMessage = useTimelineStore.getState().discardLocalMessage;
        useTimelineStore.setState({ retryLocalMessage, discardLocalMessage });
        const event = textEvent({
            id: "txn-file",
            contentType: "File",
            remoteEventId: null,
            isRemote: false,
            localSendState: { Error: { message: "M_TOO_LARGE" } },
            status: { Error: { message: "M_TOO_LARGE" } },
            senderId: "@alice:example.com",
        });

        try {
            await act(async () => {
                renderEventTile(fixture.root, { event });
            });

            const retryButton = Array.from(fixture.container.querySelectorAll("button"))
                .find((button) => button.textContent === "Retry");
            expect(retryButton).not.toBeNull();

            await act(async () => {
                retryButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            });

            expect(retryLocalMessage).toHaveBeenCalledWith(
                "client-1",
                "!room:example.com",
                "txn-file",
            );

            const discardButton = Array.from(fixture.container.querySelectorAll("button"))
                .find((button) => button.textContent === "Discard");
            expect(discardButton).not.toBeNull();

            await act(async () => {
                discardButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            });

            expect(discardLocalMessage).toHaveBeenCalledWith(
                "client-1",
                "!room:example.com",
                "txn-file",
            );
        } finally {
            useTimelineStore.setState({
                retryLocalMessage: previousRetryLocalMessage,
                discardLocalMessage: previousDiscardLocalMessage,
            });
        }
    });

    it("does not append discard controls to a fresh sending local echo", async () => {
        useClientStore.setState({
            myProfile: {
                user_id: "@alice:example.com",
                device_id: "DEVICE",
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
            id: "txn-file",
            contentType: "File",
            remoteEventId: null,
            isRemote: false,
            localSendState: "Sending",
            status: "Sending",
            senderId: "@alice:example.com",
        });

        await act(async () => {
            renderEventTile(fixture.root, { event });
        });

        const discardButton = Array.from(fixture.container.querySelectorAll("button"))
            .find((button) => button.textContent === "Discard");
        expect(discardButton).toBeUndefined();
        expect(fixture.container.textContent).not.toContain("Sending · Discard");
    });

    it("detects autoLoadRemoteGifLinks changes in sharedPropsEqualForTile", () => {
        const event = textEvent({ id: "$gif-toggle", body: "https://media1.tenor.com/cat.gif" });
        const omitted = sharedProps({ previewMedia: true, previewUrls: true });
        const off = { ...omitted, autoLoadRemoteGifLinks: false };
        const on = { ...omitted, autoLoadRemoteGifLinks: true };

        expect(sharedPropsEqualForTile(off, omitted, event)).toBe(true);
        expect(sharedPropsEqualForTile(off, on, event)).toBe(false);
    });
});
