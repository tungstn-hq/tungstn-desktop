// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { processMentionsHtml } from "./process-mentions";

describe("processMentionsHtml", () => {
    it("preserves a link with an invalid escape while processing other mentions", () => {
        const malformed = '<a href="https://matrix.to/#/@alice%:example.org">Alice</a>';
        const html = processMentionsHtml(malformed + '<a href="https://matrix.to/#/@bob:example.org">Bob</a>', {
            selfUserId: null, mentionedUserIds: [], roomMention: false,
        });
        expect(html).toContain(malformed);
        expect(html).toContain('data-user-id="@bob:example.org"');
    });

    it("identifies only the logged-in user's own mention for warning treatment", () => {
        const html = [
            '<a href="https://matrix.to/#/@bimmy:matrix.bimmy.org">Dicky Smabers</a>',
            ' and ',
            '<a href="https://matrix.to/#/@garboetlr:matrix.org">GARB</a>',
        ].join("");

        const result = processMentionsHtml(html, {
            selfUserId: "@garboetlr:matrix.org",
            mentionedUserIds: ["@bimmy:matrix.bimmy.org", "@garboetlr:matrix.org"],
            roomMention: false,
        });

        expect(result).toContain('data-user-id="@bimmy:matrix.bimmy.org"');
        expect(result).toContain('data-user-id="@garboetlr:matrix.org"');
        expect(result).toContain("mention-badge");
        expect(result).toContain("mention-badge-self");
        const doc = new DOMParser().parseFromString(result, "text/html");
        expect(doc.querySelector(".mention-badge-self")?.getAttribute("data-user-id")).toBe("@garboetlr:matrix.org");
    });

    it("does not highlight other users just because they are mentioned", () => {
        const html = '<a href="https://matrix.to/#/@bimmy:matrix.bimmy.org">Dicky Smabers</a>';

        const result = processMentionsHtml(html, {
            selfUserId: "@garboetlr:matrix.org",
            mentionedUserIds: ["@bimmy:matrix.bimmy.org"],
            roomMention: false,
        });

        expect(result).toContain('data-user-id="@bimmy:matrix.bimmy.org"');
        expect(result).toContain("mention-badge");
        expect(result).not.toContain("mention-badge-self");
    });
    it("keeps user mentions native and room mentions out of the tab order", () => {
        const html = processMentionsHtml('<a href="https://matrix.to/#/@alice:example.com">@Alice</a>', {
            selfUserId: "@alice:example.com", mentionedUserIds: ["@alice:example.com"], roomMention: true,
        });
        const doc = new DOMParser().parseFromString(html, "text/html");
        const user = doc.querySelector<HTMLButtonElement>("[data-user-id]")!;
        expect(user.tagName).toBe("BUTTON");
        expect(user.type).toBe("button");
        expect(user.textContent).toBe("Alice");
        const room = doc.querySelector("[data-room-mention]")!;
        expect(room.tagName).toBe("SPAN");
        expect(room.hasAttribute("tabindex")).toBe(false);
        expect(doc.querySelectorAll("button")).toHaveLength(1);
    });

});
