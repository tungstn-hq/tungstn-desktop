// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import {
    buildEditorFragment,
    readEditorText,
    removeEmojiTokenAfterCursor,
    removeEmojiTokenBeforeCursor,
    removeMentionTokenAfterCursor,
    removeMentionTokenBeforeCursor,
} from "./composer-editor-dom";

describe("composer editor DOM helpers", () => {
    it("round-trips text with rendered custom emoji and mentions", () => {
        const text = "hi :wave: @bimmy:example.com";
        const root = document.createElement("div");

        root.append(buildEditorFragment(
            document,
            text,
            new Map([["wave", "mxc://example.com/wave"]]),
            new Map([["@bimmy:example.com", "Bimmy"]]),
        ));

        expect(root.querySelector(".composer-emoji-node")).not.toBeNull();
        expect(root.querySelector(".composer-mention-node")?.textContent).toBe("@Bimmy");
        expect(readEditorText(root)).toBe(text);
    });

    it("reads the empty editor filler break as an empty draft", () => {
        const root = document.createElement("div");
        root.append(buildEditorFragment(document, "", new Map(), new Map()));

        expect(root.firstChild?.nodeName).toBe("BR");
        expect(readEditorText(root)).toBe("");
    });

    it("leaves slash commands as plain editor text", () => {
        const text = "/gif cats";
        const root = document.createElement("div");

        root.append(buildEditorFragment(document, text, new Map(), new Map()));

        expect(root.querySelector("[data-composer-slash-command-name]")).toBeNull();
        expect(root.querySelector("[data-slash-command-param]")).toBeNull();
        expect(readEditorText(root)).toBe(text);
    });

    it("removes custom emoji tokens around the cursor", () => {
        const roomEmoticonMap = new Map([["wave", "mxc://example.com/wave"]]);

        expect(removeEmojiTokenBeforeCursor("hi :wave: there", 9, roomEmoticonMap)).toEqual({
            nextValue: "hi  there",
            nextCursor: 3,
        });
        expect(removeEmojiTokenAfterCursor("hi :wave: there", 3, roomEmoticonMap)).toEqual({
            nextValue: "hi  there",
            nextCursor: 3,
        });
        expect(removeEmojiTokenBeforeCursor("hi :missing:", 12, roomEmoticonMap)).toBeNull();
    });

    it("removes mention tokens around the cursor on token boundaries", () => {
        const mentionLabelMap = new Map([["@bimmy:example.com", "Bimmy"]]);

        expect(removeMentionTokenBeforeCursor("hi @bimmy:example.com there", 21, mentionLabelMap)).toEqual({
            nextValue: "hi  there",
            nextCursor: 3,
        });
        expect(removeMentionTokenAfterCursor("hi @bimmy:example.com there", 3, mentionLabelMap)).toEqual({
            nextValue: "hi  there",
            nextCursor: 3,
        });
        expect(removeMentionTokenBeforeCursor("hi x@bimmy:example.com", 22, mentionLabelMap)).toBeNull();
    });
});
