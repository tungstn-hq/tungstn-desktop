// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmoticonUsage, type Emoticon, type EmoticonPack } from "@/core/types";
import { buildEffectiveRoomEmoticonState } from "../emoticons/room-emoticon-utils";
import { ChatEmojiPicker } from "./chat-emoji-picker";

const pickerSpy = vi.fn();

vi.mock("@emoji-mart/data", () => ({ default: {} }));
vi.mock("@emoji-mart/react", () => ({
    default: (props: { custom?: Array<{ id: string; name: string; emojis: Array<{ id: string }> }> }) => {
        pickerSpy(props.custom ?? []);
        return createElement("div", { "data-testid": "emoji-mart-mock" });
    },
}));

function makeEmoticon(emoticon: Pick<Emoticon, "shortcode" | "url" | "display_name" | "body" | "usage">): Emoticon {
    return {
        ...emoticon,
        image: {
            key: emoticon.shortcode,
            url: emoticon.url,
            display_name: emoticon.display_name,
            body: emoticon.body,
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
    };
}

function makePack(id: string, usage: typeof EmoticonUsage[keyof typeof EmoticonUsage], emoticons: EmoticonPack["emoticons"]): EmoticonPack {
    return {
        id,
        state_key: id,
        name: id,
        avatar_url: null,
        usage,
        emoticons,
        image_pack: {
            id,
            state_key: id,
            display_name: id,
            avatar_url: null,
            usage,
            images: emoticons.map((emoticon) => emoticon.image),
        },
    };
}

describe("ChatEmojiPicker", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        pickerSpy.mockReset();
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(async () => {
        await act(async () => {
            root.unmount();
        });
        container.remove();
    });

    it("preserves room precedence and groups custom emoji by pack name", async () => {
        const roomPack = makePack("Room Pack", EmoticonUsage.Emoji, [
            makeEmoticon({ shortcode: "blobcat", url: "mxc://room/blobcat", display_name: "Room Blobcat", body: null, usage: EmoticonUsage.Inherit }),
        ]);
        const accountPack = makePack("Personal Pack", EmoticonUsage.Emoji, [
            makeEmoticon({ shortcode: "blobcat", url: "mxc://account/blobcat", display_name: "Account Blobcat", body: null, usage: EmoticonUsage.Inherit }),
            makeEmoticon({ shortcode: "party", url: "mxc://account/party", display_name: "Party", body: null, usage: EmoticonUsage.Inherit }),
        ]);

        const state = buildEffectiveRoomEmoticonState([roomPack], [accountPack]);

        await act(async () => {
            root.render(createElement(ChatEmojiPicker, {
                clientId: "work",
                entries: state.emojiEntries,
                onSelect: vi.fn(),
            }));
        });

        const categories = pickerSpy.mock.calls.at(-1)?.[0] as Array<{ name: string; emojis: Array<{ id: string }> }>;

        expect(categories.map((category) => category.name)).toEqual(["Room Pack", "Personal Pack"]);
        expect(categories[0]?.emojis.map((emoji) => emoji.id)).toEqual(["room-blobcat"]);
        expect(categories[1]?.emojis.map((emoji) => emoji.id)).toEqual(["room-party"]);
    });

    it("uses the preferred repair source for custom emoji previews", async () => {
        const roomPack = makePack("room", EmoticonUsage.Emoji, [
            makeEmoticon({ shortcode: "blobcat", url: "mxc://room/blobcat", display_name: "Blobcat", body: null, usage: EmoticonUsage.Inherit }),
        ]);
        roomPack.emoticons[0]!.repair_url = "mxc://repair/blobcat";
        roomPack.emoticons[0]!.bad_candidate_urls = ["mxc://room/blobcat"];

        const state = buildEffectiveRoomEmoticonState([roomPack], []);

        await act(async () => {
            root.render(createElement(ChatEmojiPicker, {
                clientId: "work",
                entries: state.emojiEntries,
                onSelect: vi.fn(),
            }));
        });

        const categories = pickerSpy.mock.calls.at(-1)?.[0] as Array<{ emojis: Array<{ skins: Array<{ src: string }> }> }>;
        const preview = new URL(categories[0]!.emojis[0]!.skins[0]!.src);
        expect(preview.searchParams.get("source")).toBe("mxc://repair/blobcat");
        expect(preview.searchParams.get("clientId")).toBe("work");
    });
});
