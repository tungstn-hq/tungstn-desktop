import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { vi } from "vitest";
import type { EmoticonPack, ReactionGroup, TimelineEventData } from "@/core/types";
import type { ReplyPreviewEvent } from "@/features/timeline/model/reply-preview-event";
import { UserInfoPopoverProvider } from "@/features/user-info-popover";
import { useClientStore } from "@/stores/client-store";
import { EventTile } from "./event-tile";
import type { TimelineMessageItemSharedProps } from "./message-item";
import { ReadReceiptPopoverHost } from "./read-receipt-popover-host";

vi.mock("../composer/chat-emoji-picker", () => ({
    ChatEmojiPicker: ({ onSelect }: { onSelect: (value: string) => void }) => createElement(
        "button",
        {
            type: "button",
            "data-testid": "mock-emoji-picker",
            onClick: () => onSelect("😀"),
        },
        "emoji-picker",
    ),
}));

export interface EventTileFixture {
    container: HTMLDivElement;
    root: Root;
}

export function createEventTileFixture(): EventTileFixture {
    const container = document.createElement("div");
    document.body.appendChild(container);
    return {
        container,
        root: createRoot(container),
    };
}

export async function cleanupEventTileFixture({ container, root }: EventTileFixture): Promise<void> {
    await act(async () => {
        root.unmount();
    });
    useClientStore.setState({ myProfile: null });
    container.remove();
}

export function textEvent(params: {
    id: string;
    contentType?: "Text" | "File" | "Redacted";
    body?: string;
    replyToEventId?: string;
    replyDetails?: TimelineEventData["reply_details"];
    reactions?: ReactionGroup[];
    remoteEventId?: string | null;
    senderId?: string;
    senderName?: string;
    isRemote?: boolean;
    localSendState?: TimelineEventData["local_send_state"];
    status?: TimelineEventData["status"];
    remoteTransactionId?: string | null;
    isReplacement?: boolean;
    rtcRawType?: string | null;
}): TimelineEventData {
    const contentType = params.contentType ?? "Text";
    const content = (() => {
        switch (contentType) {
            case "File":
                return {
                    type: "File" as const,
                    body: params.body ?? "attachment.bin",
                    filename: params.body ?? "attachment.bin",
                    caption: null,
                    formatted_caption: null,
                    url: "mxc://example/attachment",
                    source_json: null,
                    mime_type: "application/octet-stream",
                    size: 1024,
                };
            case "Redacted":
                return { type: "Redacted" as const };
            case "Text":
            default:
                return {
                    type: "Text" as const,
                    body: params.body ?? "Hello timeline",
                    formatted_body: null,
                    format: null,
                };
        }
    })();

    return {
        timeline_item_id: `timeline:${params.id}`,
        event_or_transaction_id: params.id,
        remote_event_id: params.remoteEventId === undefined ? params.id : params.remoteEventId,
        transaction_id: params.remoteEventId === null ? params.id : null,
        is_remote: params.isRemote ?? true,
        local_send_state: params.localSendState ?? null,
        sender_id: params.senderId ?? "@alice:example.com",
        sender_name: params.senderName ?? "Alice",
        sender_avatar_url: null,
        timestamp: 1_700_000_000_000,
        content,
        status: params.status ?? "Synced",
        is_edited: false,
        reactions: params.reactions ?? [],
        reply_to_event_id: params.replyToEventId ?? null,
        reply_details: params.replyDetails ?? null,
        is_redacted: contentType === "Redacted",
        mentioned_user_ids: [],
        room_mention: false,
        ...(params.remoteTransactionId !== undefined ? { remote_transaction_id: params.remoteTransactionId } : {}),
        ...(params.isReplacement !== undefined ? { is_replacement: params.isReplacement } : {}),
        ...(params.rtcRawType !== undefined ? { rtc_raw_type: params.rtcRawType } : {}),
    };
}

export function sharedProps(overrides: Partial<TimelineMessageItemSharedProps> = {}): TimelineMessageItemSharedProps {
    return {
        clientId: "client-1",
        roomId: "!room:example.com",
        roomEmoticonMap: new Map(),
        autoplayGifs: false,
        collapseImagesByDefault: false,
        previewMedia: false,
        previewUrls: false,
        showStateEvents: false,
        quickReactions: [
            { wireKey: "👍", frequentToken: "👍", label: "👍" },
            { wireKey: "😀", frequentToken: "😀", label: "😀" },
            { wireKey: "❤️", frequentToken: "❤️", label: "❤️" },
        ],
        onToggleReaction: vi.fn(),
        onReply: vi.fn(),
        onBeginEdit: vi.fn(),
        onScrollToReply: vi.fn(),
        onOpenPicker: vi.fn(),
        onRedact: vi.fn(),
        onRequestRedact: vi.fn(),
        canRedactOthers: false,
        ...overrides,
    };
}

export function customEmojiPack(): EmoticonPack {
    return {
        id: "pack",
        state_key: "pack",
        name: "Room",
        avatar_url: null,
        usage: "Emoji",
        image_pack: {
            id: "pack",
            state_key: "pack",
            display_name: "Room",
            avatar_url: null,
            usage: "Emoji",
            images: [],
        },
        emoticons: [{
            shortcode: "smilecat",
            url: "mxc://example/smilecat",
            display_name: "Smile Cat",
            body: null,
            usage: "Emoji",
            image: {
                key: "smilecat",
                url: "mxc://example/smilecat",
                display_name: "Smile Cat",
                body: null,
            },
            emoji_id: null,
            pack_ref: null,
            sha256: null,
            mime: null,
            width: null,
            height: null,
            repair_url: null,
            repair_mirrors: [],
            local_url: null,
            has_local_verified_copy: false,
            last_fetch_failed_at: null,
            last_validated_at: null,
            last_validated_url: null,
            last_request_opened_at: null,
            last_request_claimed_at: null,
            last_repair_published_at: null,
            bad_candidate_urls: [],
            bad_publishers: [],
            missing_sidecar: false,
        }],
    };
}

export function directChild(parent: Element, selector: string): Element | null {
    return Array.from(parent.children).find((child) => child.matches(selector)) ?? null;
}

export interface EventTileRenderOptions {
    event: TimelineEventData;
    isHighlighted?: boolean;
    isPickerOpen?: boolean;
    repliedToEvent?: ReplyPreviewEvent | null;
    sharedProps?: TimelineMessageItemSharedProps;
    showSender?: boolean;
}

export function renderEventTile(root: Root, options: EventTileRenderOptions): void {
    const resolvedSharedProps = options.sharedProps ?? sharedProps();
    root.render(
        createElement(UserInfoPopoverProvider, null,
            createElement("ol", null,
                createElement(EventTile, {
                    event: options.event,
                    isHighlighted: options.isHighlighted ?? false,
                    isPickerOpen: options.isPickerOpen ?? false,
                    repliedToEvent: options.repliedToEvent ?? null,
                    sharedProps: resolvedSharedProps,
                    showSender: options.showSender ?? true,
                }),
            ),
            createElement(ReadReceiptPopoverHost, {
                clientId: resolvedSharedProps.clientId,
                roomId: resolvedSharedProps.roomId,
                threadRootId: resolvedSharedProps.threadRootId,
                showReadReceipts: resolvedSharedProps.showReadReceipts ?? true,
            }),
        ),
    );
}
