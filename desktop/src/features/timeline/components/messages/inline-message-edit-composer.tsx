import { scopedMediaUrl } from "@/shared/media-thumbnail-cache-url";
import { editKeys } from "../timeline-shortcuts";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { SmilePlus } from "lucide-react";
import type { MemberInfo, TimelineEventData } from "@/core/types";
import { Button } from "@/components/ui/button";
import type { RenderedEmoticon } from "../emoticons/emoticon-rendering";
import type { EffectiveEmoticonEntry } from "../emoticons/room-emoticon-utils";
import type { ComposerEditorHandle } from "../composer/composer-editor-handle";
import { LexicalComposerEditor } from "../composer/lexical-composer-editor";
import { ComposerAutocompleteList } from "../composer/composer-autocomplete-list";
import { type AutocompleteOption, useComposerAutocomplete } from "../composer/hooks/use-composer-autocomplete";
import { useComposerPickerState } from "../composer/hooks/use-composer-picker-state";
import { ChatEmojiPicker } from "../composer/chat-emoji-picker";
import { recordEmojiMartFrequentReaction } from "../emoji-mart-frequent";
import { useUrlCleanupPolicy } from "../../model/url-cleanup/use-url-cleanup-policy";
import { SimpleTooltip } from "@/components/ui/tooltip";

const MAX_LENGTH = 2000;

interface InlineMessageEditComposerProps {
    clientId: string;
    event: TimelineEventData;
    emojiEntries: EffectiveEmoticonEntry[];
    members: MemberInfo[];
    membersLoading?: boolean;
    loadMembers?: () => Promise<unknown> | unknown;
    roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>;
    mentionLabelMap: ReadonlyMap<string, string>;
    saveAllowed?: boolean;
    onCancel: () => void;
    onSave: (event: TimelineEventData, body: string) => Promise<void>;
}

function textBody(event: TimelineEventData): string {
    return event.content.type === "Text" ? event.content.body : "";
}

export function InlineMessageEditComposer({
    clientId,
    event,
    emojiEntries,
    members,
    membersLoading = false,
    loadMembers,
    roomEmoticonMap,
    mentionLabelMap,
    saveAllowed = true,
    onCancel,
    onSave,
}: InlineMessageEditComposerProps) {
    const { t } = useTranslation();
    const { policy: urlCleanupPolicy } = useUrlCleanupPolicy(clientId);
    const originalBody = textBody(event);
    const [text, setText] = useState(originalBody);
    const [cursorPosition, setCursorPosition] = useState(originalBody.length);
    const [isSaving, setIsSaving] = useState(false);
    const savingRef = useRef(false);
    const emojiPickerId = useId();
    const [error, setError] = useState<string | null>(null);
    const editorRef = useRef<ComposerEditorHandle | null>(null);
    const surfaceRef = useRef<HTMLDivElement | null>(null);
    const {
        emojiPickerOpen,
        setEmojiPickerOpen,
        setGifPickerOpen,
        emojiPickerButtonRef,
        emojiPickerRef,
    } = useComposerPickerState();

    const editorEmoticonMap = useMemo(
        () => new Map(Array.from(roomEmoticonMap, ([shortcode, emoticon]) => [shortcode, scopedMediaUrl(clientId, emoticon.src) ?? ""])),
        [clientId, roomEmoticonMap],
    );
    const {
        autocompleteState,
        autocompleteOptions,
        isAutocompleteOpen,
        isAutocompletePending,
    } = useComposerAutocomplete({
        text,
        cursorPosition,
        emojiPickerOpen,
        customEmojiEntries: emojiEntries,
        members,
        membersLoading,
        loadMembers,
    });
    const isSingleLine = !text.includes("\n");
    const canSave = saveAllowed && Boolean(text.trim()) && text.trim() !== originalBody.trim() && !isSaving;

    useEffect(() => {
        setText(originalBody);
        setCursorPosition(originalBody.length);
        setError(null);
        savingRef.current = false;
        setIsSaving(false);
        const frame = window.requestAnimationFrame(() => {
            editorRef.current?.focus();
        });
        return () => window.cancelAnimationFrame(frame);
    }, [event.remote_event_id, originalBody]);

    const handleValueChange = useCallback((nextValue: string, nextCursorPosition: number) => {
        const nextText = nextValue.slice(0, MAX_LENGTH);
        setText(nextText);
        setCursorPosition(Math.min(nextCursorPosition, nextText.length, MAX_LENGTH));
        setEmojiPickerOpen(false);
        setError(null);
    }, [setEmojiPickerOpen]);

    const insertTokenAtCursor = useCallback((token: string, range?: { start: number; end: number }) => {
        const start = range?.start ?? cursorPosition;
        const end = range?.end ?? cursorPosition;
        const needsTrailingSpace = end >= text.length || !/\s/.test(text[end] ?? "");
        const insertion = `${token}${needsTrailingSpace ? " " : ""}`;
        const next = `${text.slice(0, start)}${insertion}${text.slice(end)}`.slice(0, MAX_LENGTH);
        setText(next);
        setCursorPosition(Math.min(start + insertion.length, next.length));
        setEmojiPickerOpen(false);
        setGifPickerOpen(false);
        setError(null);
        window.requestAnimationFrame(() => {
            editorRef.current?.focus();
        });
    }, [cursorPosition, setEmojiPickerOpen, setGifPickerOpen, text]);

    const applyAutocomplete = useCallback((option: AutocompleteOption) => {
        if (!autocompleteState) return;
        if (option.kind === "emoji") recordEmojiMartFrequentReaction(option.slug);
        insertTokenAtCursor(option.slug, autocompleteState);
    }, [autocompleteState, insertTokenAtCursor]);

    const findAutocompleteOptionIndex = useCallback((target: EventTarget | null) => {
        const surface = surfaceRef.current;
        if (!surface || !(target instanceof HTMLElement)) return null;

        const editor = surface.querySelector<HTMLElement>('[data-command-target="composer-input"]');
        if (!editor) return null;

        const options = Array.from(surface.querySelectorAll<HTMLButtonElement>("[data-composer-autocomplete-option]"));
        const isEditorTarget = target === editor || editor.contains(target);
        const optionIndex = options.findIndex((option) => option === target || option.contains(target));
        if (!isEditorTarget && optionIndex < 0) return null;

        return optionIndex >= 0 ? optionIndex : 0;
    }, []);

    const handleSave = useCallback(async () => {
        if (!saveAllowed || savingRef.current) return;
        const body = text.trim();
        if (!body) return;
        if (body === originalBody.trim()) {
            onCancel();
            return;
        }

        savingRef.current = true;
        setIsSaving(true);
        setError(null);
        try {
            await onSave(event, body);
        } catch (saveError) {
            console.error("Failed to save message edit", saveError);
            setError(t("timeline.message.edit.failed", { defaultValue: "Failed to save edit." }));
            savingRef.current = false;
            setIsSaving(false);
        }
    }, [event, onCancel, onSave, originalBody, saveAllowed, t, text]);

    const handleKeyDownCapture = useCallback((keyboardEvent: KeyboardEvent<HTMLDivElement>) => {
        if (
            keyboardEvent.key !== "Enter"
            || keyboardEvent.shiftKey
            || keyboardEvent.altKey
            || keyboardEvent.ctrlKey
            || keyboardEvent.metaKey
            || keyboardEvent.nativeEvent.isComposing
            || autocompleteState?.kind !== "emoji"
            || (!isAutocompleteOpen && !isAutocompletePending)
        ) {
            return;
        }

        const optionIndex = findAutocompleteOptionIndex(keyboardEvent.target);
        if (optionIndex === null) return;

        const selectedOption = autocompleteOptions[optionIndex];
        if (!selectedOption) {
            if (isAutocompletePending) {
                keyboardEvent.preventDefault();
                keyboardEvent.stopPropagation();
            }
            return;
        }

        keyboardEvent.preventDefault();
        keyboardEvent.stopPropagation();
        applyAutocomplete(selectedOption);
    }, [
        applyAutocomplete,
        autocompleteOptions,
        autocompleteState?.kind,
        findAutocompleteOptionIndex,
        isAutocompleteOpen,
        isAutocompletePending,
    ]);

    const handleKeyDown = useCallback((keyboardEvent: KeyboardEvent<HTMLDivElement>) => {
        if (keyboardEvent.key === editKeys.cancel) {
            keyboardEvent.preventDefault();
            keyboardEvent.stopPropagation();
            onCancel();
            return;
        }

        if (!isAutocompleteOpen) return;
        if (keyboardEvent.key !== "Tab" && keyboardEvent.key !== "ArrowDown" && keyboardEvent.key !== "ArrowUp") return;
        if (keyboardEvent.key === "Tab" && keyboardEvent.shiftKey) return;

        const surface = surfaceRef.current;
        const target = keyboardEvent.target;
        if (!surface || !(target instanceof HTMLElement)) return;

        const editor = surface.querySelector<HTMLElement>('[data-command-target="composer-input"]');
        if (!editor) return;

        const options = Array.from(surface.querySelectorAll<HTMLButtonElement>("[data-composer-autocomplete-option]"));
        if (options.length === 0) return;

        const isEditorTarget = target === editor || editor.contains(target);
        const optionIndex = options.findIndex((option) => option === target || option.contains(target));
        if (!isEditorTarget && optionIndex < 0) return;

        keyboardEvent.preventDefault();
        if (keyboardEvent.key === "Tab") {
            const selectedOption = autocompleteOptions[optionIndex >= 0 ? optionIndex : 0];
            if (selectedOption) applyAutocomplete(selectedOption);
            return;
        }

        let nextOptionIndex = (optionIndex + 1) % options.length;
        if (keyboardEvent.key === "ArrowUp") {
            nextOptionIndex = optionIndex <= 0 ? options.length - 1 : optionIndex - 1;
        }
        options[nextOptionIndex]?.focus();
    }, [applyAutocomplete, autocompleteOptions, isAutocompleteOpen, onCancel]);

    return (
        <div
            className="max-w-[min(100%,64rem)]"
            data-inline-message-edit
            onKeyDown={handleKeyDown}
            onKeyDownCapture={handleKeyDownCapture}
        >
            <div ref={surfaceRef} className="relative">
                <LexicalComposerEditor
                    urlCleanupPolicy={urlCleanupPolicy}
                    ref={editorRef}
                    value={text}
                    cursorPosition={cursorPosition}
                    maxLength={MAX_LENGTH}
                    roomEmoticonMap={editorEmoticonMap}
                    mentionLabelMap={mentionLabelMap}
                    isEmpty={text.length === 0}
                    isSingleLine={isSingleLine}
                    placeholder={t("timeline.message.edit.placeholder", { defaultValue: "Edit message" })}
                    className="!max-h-48 !min-h-[2.75rem] !bg-background/80 !py-2 !pl-3 !pr-12 before:!left-3 before:!right-12"
                    onValueChange={handleValueChange}
                    onSubmit={() => { void handleSave(); }}
                    onPasteFiles={() => {}}
                />
                <SimpleTooltip content={t("timeline.composer.actions.emojiPicker", { defaultValue: "Emoji picker" })}>
                    <Button
                        ref={emojiPickerButtonRef}
                        type="button"
                        variant="ghost"
                        size="icon-md"
                        className={`absolute right-2 top-1.5 z-10 ${isAutocompleteOpen && autocompleteState?.kind === "emoji" ? "bg-accent text-foreground" : "text-muted-foreground"}`}
                        aria-expanded={emojiPickerOpen}
                        aria-controls={emojiPickerOpen ? emojiPickerId : undefined}
                        aria-label={t("timeline.composer.actions.emojiPicker", { defaultValue: "Emoji picker" })}
                        onClick={() => {
                            editorRef.current?.focus();
                            setGifPickerOpen(false);
                            setEmojiPickerOpen((current) => !current);
                        }}
                    >
                        <SmilePlus className="size-5" aria-hidden="true" />
                    </Button>
                </SimpleTooltip>
                {isAutocompleteOpen && (
                    <ComposerAutocompleteList clientId={clientId}
                        options={autocompleteOptions}
                        emoticonMap={editorEmoticonMap}
                        onApply={applyAutocomplete}
                    />
                )}
                {emojiPickerOpen && (
                    <div id={emojiPickerId} ref={emojiPickerRef} className="absolute right-0 bottom-full z-30 mb-2">
                        <ChatEmojiPicker clientId={clientId} entries={emojiEntries} onSelect={(value) => insertTokenAtCursor(value)} />
                    </div>
                )}
            </div>
            <div className="mt-1 flex flex-wrap items-baseline gap-x-1 text-xs text-muted-foreground">
                <span>{t("timeline.message.edit.escape", { defaultValue: "escape to" })}</span>
                <Button
                    type="button"
                    variant="link"
                    size="inline"
                    className="text-xs font-normal lowercase"
                    onClick={onCancel}
                >
                    {t("common.actions.cancel", { defaultValue: "cancel" })}
                </Button>
                <span aria-hidden="true">•</span>
                <span>{t("timeline.message.edit.enter", { defaultValue: "enter to" })}</span>
                <Button
                    type="button"
                    variant="link"
                    size="inline"
                    className="text-xs font-normal lowercase"
                    aria-busy={isSaving || undefined}
                    disabled={!canSave}
                    data-testid="inline-message-edit-save"
                    onClick={() => { void handleSave(); }}
                >
                    {isSaving
                        ? t("timeline.message.edit.saving", { defaultValue: "saving" })
                        : t("common.actions.save", { defaultValue: "save" })}
                </Button>
                {error && <span className="ml-2 text-destructive">{error}</span>}
            </div>
        </div>
    );
}
