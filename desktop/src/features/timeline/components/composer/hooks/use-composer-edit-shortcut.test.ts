import { describe, expect, it } from "vitest";
import type { TimelineEventData } from "@/core/types";
import {
    canUseComposerEditShortcut,
    editableComposerTextBody,
    isComposerDraftEmpty,
} from "./use-composer-edit-shortcut";

function eventWithContent(content: TimelineEventData["content"]): TimelineEventData {
    return {
        content,
        remote_event_id: "$event:example.com",
    } as TimelineEventData;
}

describe("composer edit shortcut model", () => {
    it("treats whitespace-only drafts as empty", () => {
        expect(isComposerDraftEmpty("")).toBe(true);
        expect(isComposerDraftEmpty("\n\t ")).toBe(true);
        expect(isComposerDraftEmpty("hello")).toBe(false);
    });

    it("returns text bodies only for text timeline events", () => {
        expect(editableComposerTextBody(eventWithContent({
            type: "Text",
            body: "before",
            formatted_body: null,
            format: null,
        }))).toBe("before");

        expect(editableComposerTextBody(eventWithContent({
            type: "Image",
            body: "image.png",
            filename: "image.png",
            caption: null,
            formatted_caption: null,
            url: "mxc://example.com/image",
            source_json: null,
            mime_type: "image/png",
            width: null,
            height: null,
            thumbnail_url: null,
            thumbnail_mime_type: null,
            blurhash: null,
            size: null,
            is_animated: null,
        }))).toBeNull();
        expect(editableComposerTextBody(null)).toBeNull();
    });

    it("allows focusing an active edit from an empty idle composer", () => {
        expect(canUseComposerEditShortcut({
            text: "",
            pendingAttachmentCount: 0,
            isUploadingAttachment: false,
            editingEventId: "$editing:example.com",
            lastEditableOwnEvent: null,
            canFocusActiveEdit: true,
            canBeginEditPreviousMessage: false,
        })).toBe(true);
    });

    it("allows editing the previous text event from an empty idle composer", () => {
        expect(canUseComposerEditShortcut({
            text: "",
            pendingAttachmentCount: 0,
            isUploadingAttachment: false,
            editingEventId: null,
            lastEditableOwnEvent: eventWithContent({
                type: "Text",
                body: "before",
                formatted_body: null,
                format: null,
            }),
            canFocusActiveEdit: false,
            canBeginEditPreviousMessage: true,
        })).toBe(true);
    });

    it("blocks the edit shortcut while the composer has content or attachments", () => {
        const lastEditableOwnEvent = eventWithContent({
            type: "Text",
            body: "before",
            formatted_body: null,
            format: null,
        });

        expect(canUseComposerEditShortcut({
            text: "draft",
            pendingAttachmentCount: 0,
            isUploadingAttachment: false,
            editingEventId: null,
            lastEditableOwnEvent,
            canFocusActiveEdit: false,
            canBeginEditPreviousMessage: true,
        })).toBe(false);
        expect(canUseComposerEditShortcut({
            text: "",
            pendingAttachmentCount: 1,
            isUploadingAttachment: false,
            editingEventId: null,
            lastEditableOwnEvent,
            canFocusActiveEdit: false,
            canBeginEditPreviousMessage: true,
        })).toBe(false);
        expect(canUseComposerEditShortcut({
            text: "",
            pendingAttachmentCount: 0,
            isUploadingAttachment: true,
            editingEventId: null,
            lastEditableOwnEvent,
            canFocusActiveEdit: false,
            canBeginEditPreviousMessage: true,
        })).toBe(false);
    });
});
