import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactionExtraMetadata } from "@/core/types";

export function reactionPickerId(eventId: string): string {
    return `reaction-picker-${encodeURIComponent(eventId)}`;
}

interface TimelineReactionPickerState {
    anchorRect: DOMRect;
    eventId: string;
}

export function useTimelineReactionPicker(
    onToggleReaction: (eventId: string, key: string, metadata?: ReactionExtraMetadata) => void,
) {
    const [pickerState, setPickerState] = useState<TimelineReactionPickerState | null>(null);
    const triggerRef = useRef<HTMLElement | null>(null);

    const restoreFocus = useCallback(() => {
        if (triggerRef.current?.isConnected) triggerRef.current.focus({ preventScroll: true });
    }, []);

    useEffect(() => {
        if (!pickerState) return;
        function onMouseDown(event: MouseEvent) {
            const target = event.target as HTMLElement | null;
            if (!target) return;
            if (target.closest("[data-emoji-picker-root]")) return;
            if (target.closest("[data-emoji-picker-button]")) return;
            setPickerState(null);
        }
        document.addEventListener("mousedown", onMouseDown);
        function onKeyDown(event: KeyboardEvent) {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            setPickerState(null);
            restoreFocus();
        }
        document.addEventListener("keydown", onKeyDown, true);
        return () => {
            document.removeEventListener("mousedown", onMouseDown);
            document.removeEventListener("keydown", onKeyDown, true);
        };
    }, [pickerState, restoreFocus]);

    const closePicker = useCallback(() => {
        setPickerState(null);
    }, []);

    const openPicker = useCallback((eventId: string, anchorRect: DOMRect) => {
        triggerRef.current = document.activeElement instanceof HTMLElement
            ? document.activeElement : null;
        setPickerState({ eventId, anchorRect });
    }, []);

    const selectReaction = useCallback((eventId: string, key: string, metadata?: ReactionExtraMetadata) => {
        if (metadata !== undefined) onToggleReaction(eventId, key, metadata);
        else onToggleReaction(eventId, key);
        setPickerState(null);
        restoreFocus();
    }, [onToggleReaction, restoreFocus]);

    return {
        closePicker,
        openPicker,
        pickerState,
        selectReaction,
    };
}
