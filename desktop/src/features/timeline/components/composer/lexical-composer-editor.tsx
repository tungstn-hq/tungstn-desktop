import { composerKeys } from "../timeline-shortcuts";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef } from "react";
import { cn } from "@/lib/utils";
import {
    buildEditorFragment,
    getCursorOffset,
    getSelectionOffsets,
    readEditorText,
    removeEmojiTokenAfterCursor,
    removeEmojiTokenBeforeCursor,
    removeMentionTokenAfterCursor,
    removeMentionTokenBeforeCursor,
    setCursorOffset,
    setSelectionOffsets,
} from "./composer-editor-dom";
import type { ComposerEditorHandle } from "./composer-editor-handle";
import { cleanComposerPaste } from "../../model/url-cleanup/composer-url-cleanup";
import { DEFAULT_URL_CLEANUP_POLICY, DISABLED_URL_CLEANUP_POLICY, type UrlCleanupPolicy } from "../../model/url-cleanup/policy";
import { defaultSlashCommandController } from "./composer-slash-commands";

interface ComposerEditorProps {
    urlCleanupPolicy?: UrlCleanupPolicy;
    value: string;
    cursorPosition: number;
    maxLength: number;
    roomEmoticonMap: ReadonlyMap<string, string>;
    mentionLabelMap: ReadonlyMap<string, string>;
    isEmpty: boolean;
    isSingleLine: boolean;
    className?: string;
    placeholder?: string;
    readOnly?: boolean;
    onValueChange: (value: string, cursorPosition: number) => void;
    onSubmit: () => void;
    onPasteFiles: (files: File[]) => void;
}

export const LexicalComposerEditor = forwardRef<ComposerEditorHandle, ComposerEditorProps>(
    function LexicalComposerEditor({
        urlCleanupPolicy = DEFAULT_URL_CLEANUP_POLICY,
        value,
        cursorPosition,
        maxLength,
        roomEmoticonMap,
        mentionLabelMap,
        isEmpty,
        isSingleLine,
        className,
        placeholder = "Send a message...",
        readOnly = false,
        onValueChange,
        onSubmit,
        onPasteFiles,
    }, ref) {
        const editorRef = useRef<HTMLDivElement | null>(null);
        const lastReportedRef = useRef<{ value: string; cursor: number }>({ value, cursor: cursorPosition });

        useImperativeHandle(ref, () => ({
            focus: (options) => editorRef.current?.focus(options),
            selectRange: (start: number, end: number) => {
                const root = editorRef.current;
                if (!root) return;
                root.focus();
                setSelectionOffsets(root, start, end);
            },
        }), []);

        useLayoutEffect(() => {
            const root = editorRef.current;
            if (!root) return;

            const cursor = Math.min(cursorPosition, value.length);
            lastReportedRef.current = { value, cursor };
            const textChanged = readEditorText(root) !== value;
            if (textChanged) {
                root.replaceChildren(buildEditorFragment(document, value, roomEmoticonMap, mentionLabelMap));
            }
            if (document.activeElement === root && (textChanged || getCursorOffset(root) !== cursor)) {
                setCursorOffset(root, cursor);
            }
        }, [cursorPosition, mentionLabelMap, roomEmoticonMap, value]);

        const reportSelection = useCallback(() => {
            const root = editorRef.current;
            if (!root || readOnly || readEditorText(root) !== value) return;
            const offset = getCursorOffset(root);
            if (offset === null) return;
            const cursor = Math.min(offset, value.length);
            const last = lastReportedRef.current;
            if (last.value === value && last.cursor === cursor) return;
            lastReportedRef.current = { value, cursor };
            onValueChange(value, cursor);
        }, [onValueChange, readOnly, value]);

        useEffect(() => {
            const handleSelectionChange = () => {
                if (document.activeElement === editorRef.current) reportSelection();
            };

            document.addEventListener("selectionchange", handleSelectionChange);
            return () => document.removeEventListener("selectionchange", handleSelectionChange);
        }, [reportSelection]);

        return (
            <div
                ref={editorRef}
                contentEditable={!readOnly}
                role="textbox"
                tabIndex={0}
                aria-label={placeholder}
                aria-multiline="true"
                aria-readonly={readOnly || undefined}
                suppressContentEditableWarning
                spellCheck
                className={cn(
                    "composer-editor",
                    isSingleLine && "composer-editor-single-line",
                    isEmpty && "composer-editor-empty",
                    className,
                )}
                data-command-target="composer-input"
                data-placeholder={placeholder}
                onBlur={reportSelection}
                onFocus={(event) => {
                    if (event.target !== event.currentTarget) return;

                    const root = editorRef.current;
                    if (!root) return;
                    if (readEditorText(root) !== value) {
                        root.replaceChildren(buildEditorFragment(document, value, roomEmoticonMap, mentionLabelMap));
                    }
                    setCursorOffset(root, Math.min(cursorPosition, value.length));
                }}
                onInput={() => {
                    if (readOnly) return;
                    const root = editorRef.current;
                    if (!root) return;
                    const typed = readEditorText(root);
                    const nextValue = typed.slice(0, maxLength);
                    const nextCursor = Math.min(getCursorOffset(root) ?? nextValue.length, nextValue.length);
                    if (typed !== nextValue) {
                        root.replaceChildren(buildEditorFragment(document, nextValue, roomEmoticonMap, mentionLabelMap));
                        setCursorOffset(root, nextCursor);
                    }
                    lastReportedRef.current = { value: nextValue, cursor: nextCursor };
                    onValueChange(nextValue, nextCursor);
                }}
                onPaste={(event) => {
                    if (readOnly) { event.preventDefault(); return; }
                    const directFiles = Array.from(event.clipboardData.files);
                    const itemFiles = Array.from(event.clipboardData.items)
                        .filter((item) => item.kind === "file")
                        .map((item) => item.getAsFile())
                        .filter((file): file is File => file !== null);
                    const files = directFiles.length > 0 ? directFiles : itemFiles;
                    if (files.length > 0) {
                        event.preventDefault();
                        onPasteFiles(files);
                        return;
                    }

                    event.preventDefault();
                    const text = event.clipboardData.getData("text/plain");
                    if (!text) return;

                    const root = editorRef.current;
                    const selection = root ? getSelectionOffsets(root) : null;
                    const start = Math.min(selection?.start ?? cursorPosition, value.length, maxLength);
                    const end = Math.min(selection?.end ?? cursorPosition, value.length, maxLength);
                    const draft = value.slice(0, start) + text + value.slice(end);
                    const executable = defaultSlashCommandController.getDraft(draft)?.command.behavior === "execute";
                    const { value: nextValue, cursor: nextCursor } = cleanComposerPaste(
                        value, text, start, end, maxLength, executable ? DISABLED_URL_CLEANUP_POLICY : urlCleanupPolicy,
                    );
                    // Chromium's editing command keeps this paste (including
                    // cleanup) in the native undo/redo stack. Select the exact
                    // changed span, which may include a URL around the paste.
                    if (root && typeof document.execCommand === "function") {
                        let prefix = 0;
                        while (prefix < value.length && prefix < nextValue.length && value[prefix] === nextValue[prefix]) prefix += 1;
                        let suffix = 0;
                        while (suffix < value.length - prefix && suffix < nextValue.length - prefix && value[value.length - 1 - suffix] === nextValue[nextValue.length - 1 - suffix]) suffix += 1;
                        setSelectionOffsets(root, prefix, value.length - suffix);
                        document.execCommand("insertText", false, nextValue.slice(prefix, nextValue.length - suffix));
                        setCursorOffset(root, nextCursor);
                    }
                    lastReportedRef.current = { value: nextValue, cursor: nextCursor };
                    onValueChange(nextValue, nextCursor);
                }}
                onKeyDown={(event) => {
                    if (readOnly || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                    const root = editorRef.current;
                    if (!root) return;
                    if ((event.key === "Backspace" || event.key === "Delete") && window.getSelection()?.isCollapsed === false) return;

                    if (event.key === "Backspace") {
                        const mentionDelete = removeMentionTokenBeforeCursor(value, cursorPosition, mentionLabelMap);
                        if (mentionDelete) {
                            event.preventDefault();
                            lastReportedRef.current = { value: mentionDelete.nextValue, cursor: mentionDelete.nextCursor };
                            onValueChange(mentionDelete.nextValue, mentionDelete.nextCursor);
                            return;
                        }
                        const emojiDelete = removeEmojiTokenBeforeCursor(value, cursorPosition, roomEmoticonMap);
                        if (emojiDelete) {
                            event.preventDefault();
                            lastReportedRef.current = { value: emojiDelete.nextValue, cursor: emojiDelete.nextCursor };
                            onValueChange(emojiDelete.nextValue, emojiDelete.nextCursor);
                            return;
                        }
                    }

                    if (event.key === "Delete") {
                        if (cursorPosition >= value.length) {
                            event.preventDefault();
                            return;
                        }
                        const mentionDelete = removeMentionTokenAfterCursor(value, cursorPosition, mentionLabelMap);
                        if (mentionDelete) {
                            event.preventDefault();
                            lastReportedRef.current = { value: mentionDelete.nextValue, cursor: mentionDelete.nextCursor };
                            onValueChange(mentionDelete.nextValue, mentionDelete.nextCursor);
                            return;
                        }
                        const emojiDelete = removeEmojiTokenAfterCursor(value, cursorPosition, roomEmoticonMap);
                        if (emojiDelete) {
                            event.preventDefault();
                            lastReportedRef.current = { value: emojiDelete.nextValue, cursor: emojiDelete.nextCursor };
                            onValueChange(emojiDelete.nextValue, emojiDelete.nextCursor);
                            return;
                        }
                    }

                    if (event.key === composerKeys.send && !event.shiftKey) {
                        event.preventDefault();
                        onSubmit();
                    }
                }}
            />
        );
    },
);
