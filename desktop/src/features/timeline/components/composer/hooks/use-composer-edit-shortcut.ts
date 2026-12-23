import { useCallback } from "react";
import type { TimelineEventData } from "@/core/types";

export function editableComposerTextBody(event: TimelineEventData | null | undefined): string | null {
    if (!event || event.content.type !== "Text") return null;
    return event.content.body;
}

export function isComposerDraftEmpty(text: string): boolean {
    return text.trim().length === 0;
}

interface ComposerEditShortcutEligibility {
    text: string;
    pendingAttachmentCount: number;
    isUploadingAttachment: boolean;
    editingEventId: string | null;
    lastEditableOwnEvent: TimelineEventData | null;
    canFocusActiveEdit: boolean;
    canBeginEditPreviousMessage: boolean;
}

export function canUseComposerEditShortcut({
    text,
    pendingAttachmentCount,
    isUploadingAttachment,
    editingEventId,
    lastEditableOwnEvent,
    canFocusActiveEdit,
    canBeginEditPreviousMessage,
}: ComposerEditShortcutEligibility): boolean {
    if (!isComposerDraftEmpty(text) || pendingAttachmentCount > 0 || isUploadingAttachment) return false;
    if (editingEventId) return canFocusActiveEdit;
    return canBeginEditPreviousMessage && editableComposerTextBody(lastEditableOwnEvent) !== null;
}

interface UseComposerEditShortcutArgs {
    text: string;
    pendingAttachmentCount: number;
    isUploadingAttachment: boolean;
    editingEventId: string | null;
    lastEditableOwnEvent: TimelineEventData | null;
    closePickers: () => void;
    onBeginEditPreviousMessage?: (event: TimelineEventData) => void;
    onFocusActiveEdit?: (eventId: string) => void;
    onClearReply: () => void;
}

interface UseComposerEditShortcutResult {
    canEditPreviousMessage: boolean;
    handleEditShortcut: () => void;
}

export function useComposerEditShortcut({
    text,
    pendingAttachmentCount,
    isUploadingAttachment,
    editingEventId,
    lastEditableOwnEvent,
    closePickers,
    onBeginEditPreviousMessage,
    onFocusActiveEdit,
    onClearReply,
}: UseComposerEditShortcutArgs): UseComposerEditShortcutResult {
    const canEditPreviousMessage = canUseComposerEditShortcut({
        text,
        pendingAttachmentCount,
        isUploadingAttachment,
        editingEventId,
        lastEditableOwnEvent,
        canFocusActiveEdit: Boolean(onFocusActiveEdit),
        canBeginEditPreviousMessage: Boolean(onBeginEditPreviousMessage),
    });

    const handleEditShortcut = useCallback(() => {
        if (!isComposerDraftEmpty(text) || pendingAttachmentCount > 0 || isUploadingAttachment) return;
        if (editingEventId) {
            onFocusActiveEdit?.(editingEventId);
            return;
        }

        const body = editableComposerTextBody(lastEditableOwnEvent);
        if (!lastEditableOwnEvent?.remote_event_id || body === null) return;

        closePickers();
        onClearReply();
        onBeginEditPreviousMessage?.(lastEditableOwnEvent);
    }, [
        closePickers,
        editingEventId,
        isUploadingAttachment,
        lastEditableOwnEvent,
        onBeginEditPreviousMessage,
        onClearReply,
        onFocusActiveEdit,
        pendingAttachmentCount,
        text,
    ]);

    return {
        canEditPreviousMessage,
        handleEditShortcut,
    };
}
