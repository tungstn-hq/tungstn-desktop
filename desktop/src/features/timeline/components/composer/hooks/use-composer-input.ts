import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react";
import type { GifSearchAuthMode, Permissions } from "@/core/types";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { useUrlCleanupPolicy } from "../../../model/url-cleanup/use-url-cleanup-policy";
import { recordEmojiMartFrequentReaction } from "../../emoji-mart-frequent";
import type { EffectiveEmoticonEntry } from "../../emoticons/room-emoticon-utils";
import type { ComposerEditorHandle } from "../composer-editor-handle";
import type { GifSearchResult } from "../gif-picker";
import { defaultSlashCommandController, type SlashCommandComposerController, type SlashCommandComposerEdit } from "../composer-slash-commands";
import { type AutocompleteOption, useComposerAutocomplete } from "./use-composer-autocomplete";
import { detectComposerGifCommandState } from "./use-composer-gif-command";
import { useComposerPickerState } from "./use-composer-picker-state";
import { useComposerPopoverState } from "./use-composer-popover-state";
import { useLazyRoomMembers } from "./use-room-members";

const MAX_LENGTH = 2000;

function resolveGifSearchAuthMode(
    authMode: GifSearchAuthMode | null,
    legacyMatrixAuth: boolean,
): GifSearchAuthMode {
    if (authMode === "none" || authMode === "api_key" || authMode === "matrix_openid") {
        return authMode;
    }
    return legacyMatrixAuth ? "matrix_openid" : "none";
}

export function useComposerInput({ clientId, roomId, editorRef, text, cursorPosition, setText, effectiveEmojiEntries,
    emoticonMap, customGifResults, commands = defaultSlashCommandController, permissions = null, readOnly = false }: {
    clientId: string;
    roomId: string;
    editorRef: RefObject<ComposerEditorHandle | null>;
    text: string;
    cursorPosition: number;
    setText: (value: string, cursorPosition: number) => void;
    effectiveEmojiEntries: EffectiveEmoticonEntry[];
    emoticonMap: ReadonlyMap<string, string>;
    customGifResults: GifSearchResult[];
    commands?: SlashCommandComposerController;
    permissions?: Permissions | null;
    readOnly?: boolean;
}) {
    const containerRef = useRef<HTMLDivElement>(null);
    const { policy: urlCleanupPolicy } = useUrlCleanupPolicy(clientId);
    const tenorGifSearch = usePreference<boolean>(preferenceKeys.tenorGifSearch, true);
    const gifSearchUrl = usePreference<string | null>(preferenceKeys.gifSearchUrl, null);
    const gifSearchAuthModePref = usePreference<GifSearchAuthMode | null>(preferenceKeys.gifSearchAuthMode, null);
    const gifSearchMatrixAuth = usePreference<boolean>(preferenceKeys.gifSearchMatrixAuth, false);
    const gifSearchAuthMode = resolveGifSearchAuthMode(
        gifSearchAuthModePref.value,
        gifSearchMatrixAuth.value,
    );
    const {
        members,
        isLoading: membersLoading,
        loadMembers,
    } = useLazyRoomMembers(clientId, roomId);
    const {
        emojiPickerOpen,
        gifPickerOpen,
        setEmojiPickerOpen,
        setGifPickerOpen,
        emojiPickerButtonRef,
        emojiPickerRef,
        gifPickerButtonRef,
        gifPickerRef,
    } = useComposerPickerState(containerRef);
    const {
        autocompleteState,
        autocompleteOptions,
        isAutocompleteOpen: rawIsAutocompleteOpen,
        isAutocompletePending: rawIsAutocompletePending,
    } = useComposerAutocomplete({
        text,
        cursorPosition,
        emojiPickerOpen,
        customEmojiEntries: effectiveEmojiEntries,
        commands,
        permissions,
        members,
        membersLoading,
        loadMembers,
    });
    const gifCommandState = useMemo(
        () => readOnly ? null : detectComposerGifCommandState(text, cursorPosition),
        [cursorPosition, readOnly, text],
    );
    const compactGifCommandState = gifCommandState?.query ? gifCommandState : null;
    const {
        compactGifPickerOpen,
        isAutocompleteOpen,
        isAutocompletePending,
        resetDismissedPopover,
    } = useComposerPopoverState({
        text,
        cursorPosition,
        gifCommandState: compactGifCommandState,
        isTenorGifSearchLoading: tenorGifSearch.isLoading,
        emojiPickerOpen,
        gifPickerOpen,
        rawIsAutocompleteOpen: !readOnly && rawIsAutocompleteOpen,
        rawIsAutocompletePending: !readOnly && rawIsAutocompletePending,
        setEmojiPickerOpen,
        setGifPickerOpen,
        editorRef,
        containerRef,
        onDismissComposerMode: () => {
            const edit = commands.updateParameter(text, "query", "", 0);
            if (edit) applySlashCommandEdit(edit);
        },
    });
    const slashCommandDraft = useMemo(() => {
        if (readOnly) return null;
        const draft = commands.getDraft(text);
        if (!draft || (draft.command.parameters.length > 0 && text.includes("\n"))) return null;
        if (
            draft.command.requiredPermission
            && permissions
            && !permissions[draft.command.requiredPermission]
            && text.length === draft.commandEnd
        ) {
            return null;
        }
        return draft;
    }, [commands, permissions, readOnly, text]);
    const mentionLabelMap = useMemo(
        () => new Map(
            members.map((member) => [
                member.user_id,
                member.display_name?.trim() || member.user_id,
            ]),
        ),
        [members],
    );
    const closePickers = useCallback(() => {
        setEmojiPickerOpen(false);
        setGifPickerOpen(false);
    }, [setEmojiPickerOpen, setGifPickerOpen]);
    const insertTokenAtCursor = useCallback((
        token: string,
        range?: { start: number; end: number },
        options?: { trailingSpace?: boolean },
    ) => {
        if (readOnly) return;
        const start = range?.start ?? cursorPosition;
        const end = range?.end ?? cursorPosition;
        const shouldAppendTrailingSpace = options?.trailingSpace ?? true;
        const needsTrailingSpace = shouldAppendTrailingSpace && (end >= text.length || !/\s/.test(text[end] ?? ""));
        const insertion = `${token}${needsTrailingSpace ? " " : ""}`;
        const next = `${text.slice(0, start)}${insertion}${text.slice(end)}`;
        if (next.length > MAX_LENGTH) return;
        setText(next, start + insertion.length);
        setEmojiPickerOpen(false);
        setGifPickerOpen(false);

        requestAnimationFrame(() => {
            editorRef.current?.focus();
        });
    }, [cursorPosition, text, readOnly, setText, setEmojiPickerOpen, setGifPickerOpen, editorRef]);

    const applySlashCommandEdit = useCallback((edit: SlashCommandComposerEdit) => {
        setText(edit.value, edit.cursorPosition);
        setEmojiPickerOpen(false);
        setGifPickerOpen(false);
        if (edit.autocomplete === "room-members") void loadMembers();

        requestAnimationFrame(() => {
            editorRef.current?.selectRange(edit.selection.start, edit.selection.end);
        });
    }, [loadMembers, setText, setEmojiPickerOpen, setGifPickerOpen, editorRef]);

    const applyAutocomplete = useCallback((option: AutocompleteOption) => {
        const state = autocompleteState;
        if (!state) return;
        if (option.kind === "emoji") recordEmojiMartFrequentReaction(option.slug);

        if (option.kind === "command") {
            const edit = commands.completeCommand(text, state, option.label);
            if (edit) {
                applySlashCommandEdit(edit);
                return;
            }
        }

        insertTokenAtCursor(option.slug, state, { trailingSpace: option.kind !== "emoji" });
    }, [applySlashCommandEdit, autocompleteState, commands, insertTokenAtCursor, text]);

    const selectNextSlashCommandParameter = useCallback(() => {
        if (readOnly) return false;
        const advance = commands.advanceParameter(text, cursorPosition);
        if (!advance) return false;
        if (advance.action === "submit") return "submit";
        if (advance.action === "edit") {
            applySlashCommandEdit(advance.edit);
            return "handled";
        }

        setText(text, advance.cursorPosition);
        if (advance.autocomplete === "room-members") void loadMembers();
        requestAnimationFrame(() => {
            editorRef.current?.selectRange(advance.selection.start, advance.selection.end);
        });
        return "handled";
    }, [applySlashCommandEdit, commands, cursorPosition, editorRef, loadMembers, readOnly, setText, text]);

    const showGifPickerButton = !tenorGifSearch.isLoading && tenorGifSearch.value;
    const hasCustomGifEndpoint = Boolean(gifSearchUrl.value?.trim());
    const remoteGifSearchEnabled = showGifPickerButton && hasCustomGifEndpoint;
    const gifPickerEnabled = showGifPickerButton && (remoteGifSearchEnabled || customGifResults.length > 0);

    useEffect(() => {
        if (!showGifPickerButton || readOnly) setGifPickerOpen(false);
        if (readOnly) setEmojiPickerOpen(false);
    }, [showGifPickerButton, readOnly, setGifPickerOpen, setEmojiPickerOpen]);

    function changeEditor(next: string, cursor: number, apply: (value: string, position: number) => void) {
        if (readOnly || (next === text && cursor === cursorPosition)) return;
        resetDismissedPopover();
        const edit = next !== text && commands.completeTypedCommand(next, cursor, permissions);
        if (edit) applySlashCommandEdit(edit);
        else apply(next, cursor);
    }

    const surfaceProps = {
        editorRef, text, cursorPosition, slashCommandDraft, roomEmoticonMap: emoticonMap, mentionLabelMap,
        isAutocompleteOpen: isAutocompleteOpen && !(slashCommandDraft && autocompleteState?.kind === "command"),
        isAutocompletePending, isSingleLine: !text.includes("\n"),
        autocompleteStateKind: autocompleteState?.kind ?? null, autocompleteOptions,
        showCounter: MAX_LENGTH - text.length <= 200, charsLeft: MAX_LENGTH - text.length,
        emojiPickerOpen, gifPickerOpen, compactGifPickerOpen, compactGifCommandQuery: gifCommandState?.query ?? null,
        emojiPickerButtonRef, emojiPickerRef, gifPickerButtonRef, gifPickerRef,
        effectiveEmojiEntries, showGifPickerButton, gifPickerEnabled, remoteGifSearchEnabled,
        gifSearchUrl: gifSearchUrl.value, gifSearchAuthMode, gifSearchMatrixAuth: gifSearchAuthMode === "matrix_openid", customGifResults, urlCleanupPolicy, readOnly,
        onApplyAutocompleteOption: applyAutocomplete,
        onSelectNextSlashCommandParameter: selectNextSlashCommandParameter,
        onSelectEmoji: (value: string) => insertTokenAtCursor(value, undefined, { trailingSpace: false }),
        onToggleEmojiPicker: () => {
            editorRef.current?.focus();
            setGifPickerOpen(false);
            setEmojiPickerOpen((open) => !open);
        },
        onToggleGifPicker: () => {
            if (!showGifPickerButton) return;
            editorRef.current?.focus();
            setEmojiPickerOpen(false);
            setGifPickerOpen((open) => !open);
        },
    };
    return { surfaceProps, containerRef, members, loadMembers, gifCommandState, slashCommandDraft, changeEditor,
        closePickers, setEmojiPickerOpen, setGifPickerOpen };
}
