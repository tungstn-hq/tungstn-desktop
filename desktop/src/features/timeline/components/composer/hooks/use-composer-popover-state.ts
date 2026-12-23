import { useCallback, useEffect, useState, type RefObject } from "react";
import type { ComposerEditorHandle } from "../composer-editor-handle";
import type { ComposerGifCommandState } from "./use-composer-gif-command";

interface UseComposerPopoverStateArgs {
    text: string;
    cursorPosition: number;
    gifCommandState: ComposerGifCommandState | null;
    isTenorGifSearchLoading: boolean;
    emojiPickerOpen: boolean;
    gifPickerOpen: boolean;
    rawIsAutocompleteOpen: boolean;
    rawIsAutocompletePending: boolean;
    setEmojiPickerOpen: (open: boolean) => void;
    setGifPickerOpen: (open: boolean) => void;
    editorRef: RefObject<ComposerEditorHandle | null>;
    containerRef?: RefObject<HTMLElement | null>;
    onDismissComposerMode?: () => void;
}

interface UseComposerPopoverStateResult {
    compactGifPickerOpen: boolean;
    isAutocompleteOpen: boolean;
    isAutocompletePending: boolean;
    resetDismissedPopover: () => void;
}

function isSlashCommandInputTarget(target: EventTarget | null): boolean {
    return target instanceof Element && target.closest("[data-slash-command-input-root]") !== null;
}

export function useComposerPopoverState({
    text,
    cursorPosition,
    gifCommandState,
    isTenorGifSearchLoading,
    emojiPickerOpen,
    gifPickerOpen,
    rawIsAutocompleteOpen,
    rawIsAutocompletePending,
    setEmojiPickerOpen,
    setGifPickerOpen,
    editorRef,
    containerRef,
    onDismissComposerMode,
}: UseComposerPopoverStateArgs): UseComposerPopoverStateResult {
    const [dismissedPopoverKey, setDismissedPopoverKey] = useState<string | null>(null);
    const composerPopoverKey = `${text}\u0000${cursorPosition}`;
    const dismissedCurrentPopover = dismissedPopoverKey === composerPopoverKey;
    const compactGifPickerOpen = gifCommandState !== null
        && !isTenorGifSearchLoading
        && !emojiPickerOpen
        && !gifPickerOpen
        && !dismissedCurrentPopover;
    const isAutocompleteOpen = rawIsAutocompleteOpen && gifCommandState === null && !dismissedCurrentPopover;
    const isAutocompletePending = rawIsAutocompletePending && gifCommandState === null && !dismissedCurrentPopover;
    const composerPopoverVisible = emojiPickerOpen
        || gifPickerOpen
        || compactGifPickerOpen
        || isAutocompleteOpen
        || isAutocompletePending;

    const resetDismissedPopover = useCallback(() => {
        setDismissedPopoverKey(null);
    }, []);

    const dismissPopovers = useCallback(() => {
        if (!composerPopoverVisible) return false;

        setEmojiPickerOpen(false);
        setGifPickerOpen(false);
        if (gifCommandState !== null || rawIsAutocompleteOpen || rawIsAutocompletePending) {
            setDismissedPopoverKey(composerPopoverKey);
        }
        if (gifCommandState !== null) onDismissComposerMode?.();
        requestAnimationFrame(() => {
            editorRef.current?.focus();
        });
        return true;
    }, [
        composerPopoverKey,
        composerPopoverVisible,
        editorRef,
        gifCommandState,
        onDismissComposerMode,
        rawIsAutocompleteOpen,
        rawIsAutocompletePending,
        setEmojiPickerOpen,
        setGifPickerOpen,
    ]);

    useEffect(() => {
        if (!composerPopoverVisible) return;

        function onDocumentKeyDown(event: KeyboardEvent) {
            if (
                event.key !== "Escape"
                || event.altKey
                || event.ctrlKey
                || event.metaKey
                || event.isComposing
                || (containerRef?.current && event.target instanceof Element && !containerRef.current.contains(event.target))
                || isSlashCommandInputTarget(event.target)
            ) {
                return;
            }

            if (dismissPopovers()) {
                event.preventDefault();
                event.stopPropagation();
            }
        }

        document.addEventListener("keydown", onDocumentKeyDown, true);
        return () => document.removeEventListener("keydown", onDocumentKeyDown, true);
    }, [composerPopoverVisible, containerRef, dismissPopovers]);

    return {
        compactGifPickerOpen,
        isAutocompleteOpen,
        isAutocompletePending,
        resetDismissedPopover,
    };
}
