import { useDraftStore } from "../../state/draft-store";
import { clearMediaUploadConfigCache } from "../../state/media-upload-config-cache";
import { createElement, forwardRef, type ForwardedRef } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { vi } from "vitest";
import type { RoomAccessPreview, TimelineEventData } from "@/core/types";
import type { EffectiveEmoticonEntry } from "../emoticons/room-emoticon-utils";
import type { ComposerHandle } from "./composer";
import type { GifSearchResult } from "./gif-picker";

const mocks = vi.hoisted(() => ({
    sendMessage: vi.fn(),
    sendMessageEdit: vi.fn(),
    sendUploadedAttachment: vi.fn(),
    getMediaUploadConfig: vi.fn(),
    uploadAttachment: vi.fn(),
    uploadAttachmentFile: vi.fn(),
    prepareAttachmentFile: vi.fn(),
    cancelAttachmentUpload: vi.fn(async (..._args: unknown[]) => {}),
    getRoomMembers: vi.fn(),
    kickRoomUser: vi.fn(),
    banRoomUser: vi.fn(),
    previewRoomByAddress: vi.fn(),
    joinRoomByAddress: vi.fn(),
    cancelRoomJoin: vi.fn(),
    acceptInvite: vi.fn(),
    knockRoomByAddress: vi.fn(),
    getRoom: vi.fn(),
    sendTypingNotice: vi.fn(),
    openTimeline: vi.fn(),
    selectRange: vi.fn(),
    preferenceValues: new Map<string, boolean | string | null>(),
}));

export const mockSendMessage = mocks.sendMessage;
export const mockSendMessageEdit = mocks.sendMessageEdit;
export const mockSendUploadedAttachment = mocks.sendUploadedAttachment;
export const mockGetMediaUploadConfig = mocks.getMediaUploadConfig;
export const mockUploadAttachment = mocks.uploadAttachment;
export const mockUploadAttachmentFile = mocks.uploadAttachmentFile;
export const mockPrepareAttachmentFile = mocks.prepareAttachmentFile;
export const mockCancelAttachmentUpload = mocks.cancelAttachmentUpload;
export const mockGetRoomMembers = mocks.getRoomMembers;
export const mockKickRoomUser = mocks.kickRoomUser;
export const mockBanRoomUser = mocks.banRoomUser;
export const mockPreviewRoomByAddress = mocks.previewRoomByAddress;
export const mockJoinRoomByAddress = mocks.joinRoomByAddress;
export const mockCancelRoomJoin = mocks.cancelRoomJoin;
export const mockAcceptInvite = mocks.acceptInvite;
export const mockKnockRoomByAddress = mocks.knockRoomByAddress;
export const mockGetRoom = mocks.getRoom;
export const mockSendTypingNotice = mocks.sendTypingNotice;
export const mockOpenTimeline = mocks.openTimeline;
export const mockSelectRange = mocks.selectRange;
export const mockPreferenceValues = mocks.preferenceValues;

export type { ComposerHandle };

export interface ComposerTestDom {
    container: HTMLDivElement;
    root: Root;
    createObjectUrlSpy: ReturnType<typeof vi.spyOn>;
    revokeObjectUrlSpy: ReturnType<typeof vi.spyOn>;
}

export function textTimelineEvent(overrides: Partial<TimelineEventData> = {}): TimelineEventData {
    return {
        timeline_item_id: "$last:example.com",
        event_or_transaction_id: "$last:example.com",
        remote_event_id: "$last:example.com",
        transaction_id: null,
        is_remote: true,
        local_send_state: null,
        sender_id: "@me:example.com",
        sender_name: "Me",
        sender_avatar_url: null,
        timestamp: 1,
        content: {
            type: "Text",
            body: "before",
            formatted_body: null,
            format: null,
        },
        status: "Synced",
        is_edited: false,
        reactions: [],
        reply_to_event_id: null,
        reply_details: null,
        is_redacted: false,
        mentioned_user_ids: ["@old:example.com"],
        room_mention: false,
        raw_json: null,
        ...overrides,
    };
}

export function roomAccessPreview(overrides: Partial<RoomAccessPreview> = {}): RoomAccessPreview {
    return {
        client_id: "client",
        room_id: "!preview:example.org",
        address: "#room:example.org",
        display_name: "Preview Room",
        avatar_url: null,
        topic: null,
        room_type: "Default",
        is_direct: false,
        member_count: 1,
        membership: "Left",
        join_rule: "Public",
        join_rule_raw: null,
        allowed_room_ids: [],
        can_join_restricted: false,
        ...overrides,
    };
}

export function keydown(target: Element, key: string): KeyboardEvent {
    const event = new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
    });
    target.dispatchEvent(event);
    return event;
}

export function customEmojiEntry(): EffectiveEmoticonEntry {
    const image = {
        key: "tungstn",
        url: "mxc://example.com/tungstn",
        display_name: null,
        body: null,
    };
    const emoticon = {
        shortcode: "tungstn",
        url: "mxc://example.com/tungstn-static",
        display_name: null,
        body: null,
        usage: "Emoji" as const,
        image,
        emoji_id: null,
        pack_ref: null,
        sha256: null,
        mime: null,
        width: null,
        height: null,
        repair_url: "https://repair.example/tungstn.webp",
        repair_mirrors: [],
        local_url: "file:///tmp/tungstn.webp",
        has_local_verified_copy: true,
        last_fetch_failed_at: null,
        last_validated_at: null,
        last_validated_url: "file:///tmp/tungstn.webp",
        last_request_opened_at: null,
        last_request_claimed_at: null,
        last_repair_published_at: null,
        bad_candidate_urls: [],
        bad_publishers: [],
        missing_sidecar: false,
    };
    return {
        pack: {
            id: "account-pack",
            state_key: "account-pack",
            name: "Account emoji",
            avatar_url: null,
            usage: "Emoji" as const,
            emoticons: [emoticon],
            image_pack: {
                id: "account-pack",
                state_key: "account-pack",
                display_name: "Account emoji",
                avatar_url: null,
                usage: "Emoji" as const,
                images: [image],
            },
        },
        emoticon,
        usage: "Emoji",
        source: "account",
    };
}

export function resetComposerTestMocks() {
    clearMediaUploadConfigCache();
    useDraftStore.setState({ entries: {}, roomIds: {} });
    const { useJoinOperationStore } = navigationModule;
    useJoinOperationStore.getState().reset();
    mockSendMessage.mockReset();
    mockSendMessageEdit.mockReset();
    mockSendUploadedAttachment.mockReset();
    mockGetMediaUploadConfig.mockReset();
    mockUploadAttachment.mockReset();
    mockUploadAttachmentFile.mockReset();
    mockPrepareAttachmentFile.mockReset();
    mockGetRoomMembers.mockReset();
    mockKickRoomUser.mockReset();
    mockBanRoomUser.mockReset();
    mockPreviewRoomByAddress.mockReset();
    mockJoinRoomByAddress.mockReset();
    mockCancelRoomJoin.mockReset();
    mockAcceptInvite.mockReset();
    mockKnockRoomByAddress.mockReset();
    mockGetRoom.mockReset();
    mockSendTypingNotice.mockReset();
    mockOpenTimeline.mockReset();
    mockSelectRange.mockReset();
    mockPreferenceValues.clear();

    mockGetRoomMembers.mockResolvedValue([
        {
            user_id: "@bimmy:matrix.bimmy.org",
            display_name: "Dicky Smabers",
            avatar_url: null,
            role: "Member",
            presence: "Unknown",
        },
    ]);
    mockPreviewRoomByAddress.mockImplementation((address: string, clientId?: string | null) => Promise.resolve(
        roomAccessPreview({
            client_id: clientId ?? "client",
            address,
        }),
    ));
    mockKickRoomUser.mockResolvedValue(undefined);
    mockBanRoomUser.mockResolvedValue(undefined);
    mockJoinRoomByAddress.mockResolvedValue("!joined:example.org");
    mockCancelRoomJoin.mockResolvedValue(undefined);
    mockAcceptInvite.mockResolvedValue(undefined);
    mockKnockRoomByAddress.mockResolvedValue("!knocked:example.org");
    mockGetRoom.mockResolvedValue(null);
    mockSendTypingNotice.mockResolvedValue(undefined);
    mockSendMessage.mockResolvedValue("");
    mockSendMessageEdit.mockResolvedValue("");
    mockSendUploadedAttachment.mockResolvedValue("");
    mockGetMediaUploadConfig.mockResolvedValue({ maxUploadBytes: Number.MAX_SAFE_INTEGER });
    mockUploadAttachment.mockImplementation((
        _clientId: string,
        _roomId: string,
        filename: string,
        mimeType: string,
        dataBase64: string,
    ) => Promise.resolve({
        filename,
        mime_type: mimeType,
        size: atob(dataBase64).length,
        source_json: null,
        url: `mxc://example.org/${filename}`,
    }));
    mockUploadAttachmentFile.mockResolvedValue(null);
    mockPrepareAttachmentFile.mockResolvedValue(null);
    mockOpenTimeline.mockResolvedValue(undefined);
}

export function setupComposerTestDom(): ComposerTestDom {
    resetComposerTestMocks();

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const createObjectUrlSpy = vi.spyOn(URL, "createObjectURL").mockImplementation((value) =>
        `blob:${value instanceof File ? value.name : "attachment"}`);
    const revokeObjectUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

    return {
        container,
        root,
        createObjectUrlSpy,
        revokeObjectUrlSpy,
    };
}

export async function cleanupComposerTestDom({
    root,
    container,
    createObjectUrlSpy,
    revokeObjectUrlSpy,
}: ComposerTestDom) {
    await act(async () => {
        root.unmount();
    });
    container.remove();
    createObjectUrlSpy.mockRestore();
    revokeObjectUrlSpy.mockRestore();
}

interface MockEditorHandle {
    focus: () => void;
    selectRange: (start: number, end: number) => void;
}

function bindMockEditorHandle(ref: ForwardedRef<MockEditorHandle>) {
    const handle = {
        focus: () => { },
        selectRange: (...args: [number, number]) => mockSelectRange(...args),
    };
    if (typeof ref === "function") {
        ref(handle);
    } else if (ref) {
        ref.current = handle;
    }
}

vi.mock("@/core/platform/local-drafts", () => ({
    localDraftApi: () => ({
        read: async () => ({ epoch: "test", draft: null }),
        write: async () => undefined,
        list: async () => [],
        recover: async () => undefined,
        clearAccount: async () => undefined,
    }),
}));

vi.mock("@/core/bridge/rooms", () => ({
    acceptInvite: (...args: unknown[]) => mockAcceptInvite(...args),
    banRoomUser: (...args: unknown[]) => mockBanRoomUser(...args),
    cancelRoomJoin: (...args: unknown[]) => mockCancelRoomJoin(...args),
    getRoom: (...args: unknown[]) => mockGetRoom(...args),
    getRooms: async () => [],
    getRoomMembers: (...args: unknown[]) => mockGetRoomMembers(...args),
    getMediaUploadConfig: (...args: unknown[]) => mockGetMediaUploadConfig(...args),
    joinRoomByAddress: (...args: unknown[]) => mockJoinRoomByAddress(...args),
    kickRoomUser: (...args: unknown[]) => mockKickRoomUser(...args),
    knockRoomByAddress: (...args: unknown[]) => mockKnockRoomByAddress(...args),
    previewRoomByAddress: (...args: unknown[]) => mockPreviewRoomByAddress(...args),
    sendUploadedAttachment: (...args: unknown[]) => mockSendUploadedAttachment(...args),
    sendMessage: (...args: unknown[]) => mockSendMessage(...args),
    sendMessageEdit: (...args: unknown[]) => mockSendMessageEdit(...args),
    sendTypingNotice: (...args: unknown[]) => mockSendTypingNotice(...args),
    uploadAttachment: (...args: unknown[]) => mockUploadAttachment(...args),
    uploadAttachmentFile: (...args: unknown[]) => mockUploadAttachmentFile(...args),
    prepareAttachmentFile: (...args: unknown[]) => mockPrepareAttachmentFile(...args),
    cancelAttachmentUpload: (...args: unknown[]) => mockCancelAttachmentUpload(...args),
}));

vi.mock("@/features/timeline/state/timeline-store-access", () => ({
    useTimelineOpenAction: () => mockOpenTimeline,
}));

vi.mock("@/hooks/use-preference", () => ({
    preferenceKeys: {
        autoFocusMessageInput: "autoFocusMessageInput",
        accountPrivacyTypingIndicators: (clientId: string) => `account.${clientId}.privacy.typing_indicators`,
        tenorGifSearch: "tenorGifSearch",
        gifSearchUrl: "gifSearchUrl",
    },
    usePreference: (key: string, fallback: boolean | string | null) => {
        if (key === "autoFocusMessageInput") return { value: false, isLoading: false };
        if (mockPreferenceValues.has(key)) {
            return { value: mockPreferenceValues.get(key), isLoading: false };
        }
        return { value: fallback, isLoading: false };
    },
}));

vi.mock("./typing-indicator", () => ({
    TypingIndicator: () => null,
}));

vi.mock("./chat-emoji-picker", () => ({
    ChatEmojiPicker: () => createElement("div", { "data-testid": "emoji-picker-content" }, "emoji-picker"),
}));

vi.mock("./gif-picker", () => ({
    GifPicker: ({ onSelect }: { onSelect: (gif: GifSearchResult) => Promise<void> }) => createElement("button", { "data-testid": "gif-picker-content", onClick: () => { void onSelect({ previewUrl: "https://example.org/gif", fullResUrl: "https://example.org/gif", width: 100, height: 100, mimeType: "image/gif" }); } }, "gif-picker"),
    CompactGifPicker: ({ query, onSelect }: { query: string; onSelect: (gif: GifSearchResult) => Promise<void> }) => createElement("button", { "data-testid": "compact-gif-picker-content", onClick: () => { void onSelect({ previewUrl: "https://example.org/gif", fullResUrl: "https://example.org/gif", width: 100, height: 100, mimeType: "image/gif" }); } }, query),
}));

vi.mock("./lexical-composer-editor", () => ({
    LexicalComposerEditor: forwardRef<MockEditorHandle, {
        value: string;
        onValueChange: (value: string, cursorPosition: number) => void;
        onPasteFiles: (files: File[]) => void;
        onSubmit: () => void;
    }>(function MockLexicalComposerEditor(props, ref) {
        bindMockEditorHandle(ref);

        return createElement(
            "div",
            null,
            createElement("div", {
                "data-command-target": "composer-input",
                "data-testid": "mock-editor",
                "data-value": props.value,
                tabIndex: 0,
                onInput: (event: { currentTarget: HTMLElement }) => {
                    const text = event.currentTarget.textContent ?? "";
                    props.onValueChange(text, text.length);
                },
            }),
            createElement("button", { type: "button", "data-testid": "set-query", onClick: () => props.onValueChange("@bi", 3) }, "set-query"),
            createElement("button", { type: "button", "data-testid": "set-emoji-query", onClick: () => props.onValueChange(":tung", 5) }, "set-emoji-query"),
            createElement("button", { type: "button", "data-testid": "set-slash-command-query", onClick: () => props.onValueChange("/ig", 3) }, "set-slash-command-query"),
            createElement("button", { type: "button", "data-testid": "set-gif-slash-command-query", onClick: () => props.onValueChange("/g", 2) }, "set-gif-slash-command-query"),
            createElement("button", { type: "button", "data-testid": "type-complete-gif-slash-command", onClick: () => props.onValueChange("/gif", 4) }, "type-complete-gif-slash-command"),
            createElement("button", { type: "button", "data-testid": "cursor-only", onClick: () => props.onValueChange("", 0) }, "cursor-only"),
            createElement("button", { type: "button", "data-testid": "type-message", onClick: () => props.onValueChange("hello", 5) }, "type-message"),
            createElement("button", { type: "button", "data-testid": "type-markdown-list", onClick: () => props.onValueChange("- one\n- two", 11) }, "type-markdown-list"),
            createElement("button", { type: "button", "data-testid": "type-raw-mention", onClick: () => props.onValueChange("hi @bimmy:matrix.bimmy.org", 27) }, "type-raw-mention"),
            createElement("button", { type: "button", "data-testid": "type-gif-command", onClick: () => props.onValueChange("/gif goku", 9) }, "type-gif-command"),
            createElement("button", { type: "button", "data-testid": "type-join-command", onClick: () => props.onValueChange("/join #room:example.org", 23) }, "type-join-command"),
            createElement("button", { type: "button", "data-testid": "type-custom-emoji", onClick: () => props.onValueChange("hello :tungstn:", 15) }, "type-custom-emoji"),
            createElement("button", { type: "button", "data-testid": "type-whitespace", onClick: () => props.onValueChange("\n", 1) }, "type-whitespace"),
            createElement("button", { type: "button", "data-testid": "clear-message", onClick: () => props.onValueChange("", 0) }, "clear-message"),
            createElement(
                "button",
                {
                    type: "button",
                    "data-testid": "paste-attachment",
                    onClick: () => props.onPasteFiles([
                        new File(["pasted"], "pasted.png", { type: "image/png" }),
                    ]),
                },
                "paste-attachment",
            ),
            createElement("button", { type: "button", "data-testid": "submit", onClick: () => props.onSubmit() }, "submit"),
        );
    }),
}));

const navigationModule = await import("@/features/navigation");
const composerModule = await import("./composer");
export const Composer = composerModule.Composer;
export const useJoinOperationStore = navigationModule.useJoinOperationStore;
