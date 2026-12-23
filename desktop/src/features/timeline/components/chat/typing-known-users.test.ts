import { describe, expect, it } from "vitest";
import { buildTypingKnownUsers } from "./typing-known-users";

describe("buildTypingKnownUsers", () => {
    it("uses the active account profile for the current user", () => {
        const users = buildTypingKnownUsers({
            events: [{
                sender_id: "@me:example.com",
                sender_name: "@me:example.com",
                sender_avatar_url: null,
            }],
            members: [],
            ownProfile: {
                user_id: "@me:example.com",
                display_name: "Me",
                avatar_url: "mxc://example.com/me",
            },
        });

        expect(users.get("@me:example.com")).toEqual({
            display_name: "Me",
            avatar_url: "mxc://example.com/me",
        });
    });

    it("uses room member profile data before timeline sender snapshots", () => {
        const users = buildTypingKnownUsers({
            events: [{
                sender_id: "@alice:example.com",
                sender_name: "Old Alice",
                sender_avatar_url: "mxc://example.com/old",
            }],
            members: [{
                user_id: "@alice:example.com",
                display_name: "Alice",
                avatar_url: "mxc://example.com/alice",
            }],
            ownProfile: null,
        });

        expect(users.get("@alice:example.com")).toEqual({
            display_name: "Alice",
            avatar_url: "mxc://example.com/alice",
        });
    });

    it("fills missing member avatar data from timeline sender snapshots", () => {
        const users = buildTypingKnownUsers({
            events: [{
                sender_id: "@alice:example.com",
                sender_name: "Old Alice",
                sender_avatar_url: "mxc://example.com/alice",
            }],
            members: [{
                user_id: "@alice:example.com",
                display_name: "Alice",
                avatar_url: null,
            }],
            ownProfile: null,
        });

        expect(users.get("@alice:example.com")).toEqual({
            display_name: "Alice",
            avatar_url: "mxc://example.com/alice",
        });
    });
});
