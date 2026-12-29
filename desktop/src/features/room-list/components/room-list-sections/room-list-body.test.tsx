// @vitest-environment happy-dom

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MemberPresence, MemberRole, RoomType, type MemberInfo, type RoomSummary } from "@/core/types";
import { UserInfoPopoverProvider } from "@/features/user-info-popover";
import { avatarCache, avatarCacheUrl } from "@/shared/avatar-cache";
import { RoomListBody } from "./room-list-body";
import type { VoiceSidebarParticipant } from "../room-list/use-voice-participants";

const baseRoom = (overrides: Partial<RoomSummary>): RoomSummary => ({
    client_id: "client-1",
    room_id: "!room:example.com",
    display_name: "General",
    avatar_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade: {
        predecessor_room_id: null,
        successor_room_id: null,
        successor_reason: null,
    },
    room_type: RoomType.Default,
    membership: "Joined",
    is_encrypted: false,
    is_direct: false,
    invite_sender_id: null,
    can_invite: true,
    unread_count: 0,
    highlight_count: 0,
    last_event_timestamp: 1,
    last_event_preview: null,
    push_rule: "Notify",
    member_count: 3,
    ...overrides,
});

describe("RoomListBody static rendering", () => {
    it("spaces direct messages and the trailing new-chat action together", () => {
        const markup = renderToStaticMarkup(createElement(RoomListBody, {
            isHomeMode: true,
            rooms: [
                baseRoom({
                    room_id: "!dm:example.com",
                    display_name: "Alice Example",
                    is_direct: true,
                    is_encrypted: true,
                    member_count: 2,
                }),
                baseRoom({ room_id: "!bob:example.com", display_name: "Bob", is_direct: true }),
            ],
            activeRoomId: null,
            showRoomAvatars: false,
            onNewChatClick: vi.fn(),
            joinedVoiceRoomId: null,
            voiceParticipantsByRoomId: {},
            onSelect: vi.fn(),
        }));

        const container = document.createElement("div");
        container.innerHTML = markup;
        const buttons = container.querySelectorAll(".space-y-1 > li button");
        expect(Array.from(buttons, (button) => button.getAttribute("aria-label")))
            .toEqual(["Alice Example", "Bob", "New chat"]);
    });

    it("uses avatars for direct message row indicators", () => {
        const markup = renderToStaticMarkup(createElement(RoomListBody, {
            isHomeMode: true,
            rooms: [
                baseRoom({
                    room_id: "!dm:example.com",
                    display_name: "Alice Example",
                    is_direct: true,
                    is_encrypted: true,
                    member_count: 2,
                }),
            ],
            activeRoomId: null,
            showRoomAvatars: false,
            joinedVoiceRoomId: null,
            voiceParticipantsByRoomId: {},
            onSelect: vi.fn(),
        }));

        expect(markup).toContain("data-slot=\"avatar\"");
        expect(markup).toContain("Alice Example");
    });

    it("renders direct-message avatars with the shared stable SDK poster", () => {
        const avatarSource = "mxc://example.com/alice-gif";
        const directPartner: MemberInfo = {
            user_id: "@alice:example.com",
            display_name: "Alice",
            avatar_url: avatarSource,
            role: MemberRole.Member,
            presence: MemberPresence.Online,
            power_level: 0,
            is_creator: false,
        };
        const room = baseRoom({
            room_id: "!dm:example.com",
            display_name: "Alice",
            is_direct: true,
            member_count: 2,
        });
        avatarCache.markOk(avatarCacheUrl(avatarSource, {
            clientId: "client-1",
            size: "md",
            thumbnail: true,
        }));
        const markup = renderToStaticMarkup(createElement(RoomListBody, {
            isHomeMode: true,
            rooms: [room],
            activeRoomId: null,
            showRoomAvatars: false,
            directPartnersByRoomKey: {
                "client-1:!dm:example.com": directPartner,
            },
            joinedVoiceRoomId: null,
            voiceParticipantsByRoomId: {},
            onSelect: vi.fn(),
        }));

        expect(markup).toContain("tungstn-media-cache://thumbnail");
        expect(markup).toContain("animated=false");
        expect(markup).not.toContain("tungstn-media-playback://media");
    });

    it("uses room initials while a direct room partner avatar is unresolved", () => {
        const markup = renderToStaticMarkup(createElement(RoomListBody, {
            isHomeMode: true,
            rooms: [
                baseRoom({
                    room_id: "!dm:example.com",
                    display_name: "Alice Example",
                    avatar_url: "https://example.com/room.png",
                    is_direct: true,
                    member_count: 2,
                }),
            ],
            activeRoomId: null,
            showRoomAvatars: true,
            directPartnersByRoomKey: { "client-1:!dm:example.com": null },
            joinedVoiceRoomId: null,
            voiceParticipantsByRoomId: {},
            onSelect: vi.fn(),
        }));

        expect(markup).not.toContain("https://example.com/room.png");
        expect(markup).toContain("Alice Example");
    });

    it("falls back to initials for multi-person direct rooms", () => {
        const markup = renderToStaticMarkup(createElement(RoomListBody, {
            isHomeMode: true,
            rooms: [
                baseRoom({
                    room_id: "!group-dm:example.com",
                    display_name: "Project Group",
                    avatar_url: "https://example.com/group.png",
                    is_direct: true,
                    member_count: 4,
                }),
            ],
            activeRoomId: null,
            showRoomAvatars: true,
            directPartnersByRoomKey: {
                "client-1:!group-dm:example.com": {
                    user_id: "@alice:example.com",
                    display_name: "Alice",
                    avatar_url: "https://example.com/alice.png",
                    role: MemberRole.Member,
                    presence: MemberPresence.Online,
                    power_level: 0,
                    is_creator: false,
                },
            },
            joinedVoiceRoomId: null,
            voiceParticipantsByRoomId: {},
            onSelect: vi.fn(),
        }));

        expect(markup).toContain("data-slot=\"avatar\"");
        expect(markup).not.toContain("https://example.com/group.png");
        expect(markup).not.toContain("https://example.com/alice.png");
    });

    it("colors the current voice channel icon with the success color", () => {
        const markup = renderToStaticMarkup(createElement(RoomListBody, {
            isHomeMode: false,
            rooms: [
                baseRoom({ room_id: "!voice:example.com", display_name: "Voice Lounge", room_type: RoomType.VoipRoom }),
                baseRoom({ room_id: "!other-voice:example.com", display_name: "Other Voice", room_type: RoomType.VoipRoom }),
            ],
            activeRoomId: null,
            showRoomAvatars: false,
            joinedVoiceRoomId: "!voice:example.com",
            voiceParticipantsByRoomId: {},
            onSelect: vi.fn(),
        }));

        expect(markup).toContain("Voice Lounge");
        expect(markup).toContain("text-success");
    });

    it("renders collapsible room and voice channel groups", () => {
        const markup = renderToStaticMarkup(createElement(RoomListBody, {
            isHomeMode: false,
            rooms: [
                baseRoom({ room_id: "!chat:example.com", display_name: "Chat" }),
                baseRoom({ room_id: "!voice:example.com", display_name: "Voice Lounge", room_type: RoomType.VoipRoom }),
            ],
            activeRoomId: null,
            showRoomAvatars: false,
            joinedVoiceRoomId: null,
            voiceParticipantsByRoomId: {},
            onSelect: vi.fn(),
        }));

        expect(markup).toContain("Rooms");
        expect(markup).toContain("Voice");
        expect(markup).toContain("group-data-[state=open]/collapsible:rotate-180");
    });

    it("renders compact section header controls while collapsed", () => {
        const markup = renderToStaticMarkup(createElement(RoomListBody, {
            isHomeMode: false,
            rooms: [
                baseRoom({ room_id: "!chat:example.com", display_name: "Chat" }),
                baseRoom({ room_id: "!voice:example.com", display_name: "Voice Lounge", room_type: RoomType.VoipRoom }),
            ],
            activeRoomId: null,
            showRoomAvatars: false,
            isSidebarCollapsed: true,
            joinedVoiceRoomId: null,
            voiceParticipantsByRoomId: {},
            onSelect: vi.fn(),
        }));

        expect(markup).toContain('aria-label="Collapse Rooms"');
        expect(markup).toContain('aria-label="Collapse Voice"');
        expect(markup).toContain('group-data-[collapsible=icon]/sidebar:flex');
        expect(markup).toContain('group-data-[state=open]/collapsible:rotate-180');
        expect(markup).toContain("transition-none");
        expect(markup).toContain('aria-expanded="true"');
        expect(markup).toContain("Chat");
        expect(markup).toContain("Voice Lounge");
    });

    it("renders joined voice participants indented under the active voice channel", () => {
        const participants: VoiceSidebarParticipant[] = [
            { member: {
                user_id: "@alice:example.com",
                display_name: "Alice",
                avatar_url: null,
                role: MemberRole.Member,
                presence: MemberPresence.Online,
                power_level: 0,
                is_creator: false,
            }, userId: "@alice:example.com", participantIdentities: [], isSelf: false, isSpeaking: false, isMuted: false, isDeafened: false, isLive: false, hasLiveAudioContext: false },
        ];
        const markup = renderToStaticMarkup(createElement(
            UserInfoPopoverProvider,
            null,
            createElement(RoomListBody, {
                isHomeMode: false,
                rooms: [baseRoom({ room_id: "!voice:example.com", display_name: "Voice Lounge", room_type: RoomType.VoipRoom })],
                activeRoomId: null,
                showRoomAvatars: false,
                voiceParticipantsByRoomId: { "!voice:example.com": participants },
                onSelect: vi.fn(),
            }),
        ));

        expect(markup).toContain("Voice Lounge");
        expect(markup).toContain("Alice");
        expect(markup).toContain('data-slot="voice-sidebar-participants"');
        expect(markup).toContain("ml-9 mr-2 mt-1 pb-1.5 group-data-[collapsible=icon]/sidebar:hidden space-y-1");
    });

    it("renders a pinned Inbox row with mention badge above direct messages when onInboxClick is provided", () => {
        const markup = renderToStaticMarkup(createElement(RoomListBody, {
            isHomeMode: true,
            rooms: [
                baseRoom({
                    room_id: "!dm:example.com",
                    display_name: "Alice Example",
                    is_direct: true,
                    member_count: 2,
                }),
            ],
            activeRoomId: null,
            showRoomAvatars: false,
            onInboxClick: vi.fn(),
            isInboxActive: true,
            inboxMentionCount: 4,
            onNewChatClick: vi.fn(),
            joinedVoiceRoomId: null,
            voiceParticipantsByRoomId: {},
            onSelect: vi.fn(),
        }));

        const container = document.createElement("div");
        container.innerHTML = markup;
        const buttons = container.querySelectorAll(".space-y-1 > li button");
        expect(Array.from(buttons, (button) => button.getAttribute("aria-label")))
            .toEqual(["Inbox", "Alice Example", "New chat"]);
        const inboxButton = container.querySelector<HTMLButtonElement>('[data-slot="sidebar-inbox-row"]')!;
        expect(inboxButton.getAttribute("aria-current")).toBe("page");
        expect(inboxButton.querySelector(":scope > svg")).not.toBeNull();
        expect(inboxButton.querySelector("span > svg")).toBeNull();
        expect(inboxButton.querySelector('[data-slot="notification-badge"]')?.textContent).toBe("4");
        expect(inboxButton.querySelector('[data-slot="notification-badge"]')?.getAttribute("aria-label")).toBe("4 unread mentions");
    });
});
