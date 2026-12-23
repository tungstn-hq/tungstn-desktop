// @vitest-environment happy-dom
import { createElement, createRef, type RefObject } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComposerEditorHandle } from "./composer-editor-handle";
import { ComposerSlashCommandInput, type SlashCommandParameterRenderMetadataMap } from "./composer-slash-command-input";
import { defaultSlashCommandController, type SlashCommandDraft } from "./composer-slash-commands";

function getDraft(value: string): SlashCommandDraft {
    const draft = defaultSlashCommandController.getDraft(value);
    if (!draft) throw new Error(`Expected slash command draft for ${value}`);
    return draft;
}

function setInputValue(input: HTMLInputElement, value: string) {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    descriptor?.set?.call(input, value);
    input.setSelectionRange(value.length, value.length);
    input.dispatchEvent(new InputEvent("input", {
        bubbles: true,
        inputType: "insertText",
        data: value,
    }));
}

describe("ComposerSlashCommandInput", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(async () => {
        await act(async () => {
            root.unmount();
        });
        container.remove();
    });

    async function renderSlashInput(
        value: string,
        props: Partial<{
            cursorPosition: number;
            editorRef: RefObject<ComposerEditorHandle | null>;
            onValueChange: (nextValue: string, nextCursorPosition: number) => void;
            onSubmit: () => void;
            onCancel: () => void;
            onPasteFiles: (files: File[]) => void;
            parameterMetadata: SlashCommandParameterRenderMetadataMap;
        }> = {},
    ) {
        const editorRef = props.editorRef ?? createRef<ComposerEditorHandle>();
        const onValueChange = props.onValueChange ?? vi.fn();
        const onSubmit = props.onSubmit ?? vi.fn();
        const onCancel = props.onCancel ?? vi.fn();
        const onPasteFiles = props.onPasteFiles ?? vi.fn();

        await act(async () => {
            root.render(createElement(ComposerSlashCommandInput, {
                ref: editorRef,
                value,
                cursorPosition: props.cursorPosition,
                draft: getDraft(value),
                parameterMetadata: props.parameterMetadata,
                onValueChange,
                onSubmit,
                onCancel,
                onPasteFiles,
            }));
        });

        return {
            editorRef,
            onValueChange,
            onSubmit,
            onCancel,
            onPasteFiles,
        };
    }

    it("focuses an empty parameter input by logical text range", async () => {
        const editorRef = createRef<ComposerEditorHandle>();
        await renderSlashInput("/gif ", { editorRef });

        await act(async () => {
            editorRef.current?.selectRange(5, 5);
        });

        const input = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="query"]');
        expect(document.activeElement).toBe(input);
        expect(input?.placeholder).toBe("search");
        expect(input?.value).toBe("");
        expect(input?.getAttribute("size")).toBeNull();
        expect(input?.className).toContain("[field-sizing:content]");
        expect(input?.selectionStart).toBe(0);
        expect(input?.selectionEnd).toBe(0);
    });

    it("reports parameter input edits as full composer text", async () => {
        const onValueChange = vi.fn();
        const editorRef = createRef<ComposerEditorHandle>();
        await renderSlashInput("/gif ", { editorRef, onValueChange });

        await act(async () => {
            editorRef.current?.selectRange(5, 5);
        });

        const input = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="query"]');
        expect(input).not.toBeNull();

        await act(async () => {
            if (!input) return;
            setInputValue(input, "cats and dogs");
        });

        expect(onValueChange).toHaveBeenCalledWith("/gif cats and dogs", 18);
    });

    it("preserves spaces in variadic free-text parameter inputs", async () => {
        await renderSlashInput("/gif cats ");

        const input = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="query"]');
        expect(input?.value).toBe("cats ");
    });

    it("clears a non-empty parameter input with Escape before canceling slash command input", async () => {
        const onValueChange = vi.fn();
        const onCancel = vi.fn();
        await renderSlashInput("/gif cats", { onValueChange, onCancel });

        const input = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="query"]');
        const escape = new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
        });

        await act(async () => {
            input?.dispatchEvent(escape);
        });

        expect(escape.defaultPrevented).toBe(true);
        expect(onValueChange).toHaveBeenCalledWith("/gif ", 5);
        expect(onCancel).not.toHaveBeenCalled();
    });

    it("renders missing and invalid parameters with placeholder and validation state", async () => {
        await renderSlashInput("/ignore ");

        const emptyInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="userId"]');
        const emptyChip = container.querySelector<HTMLElement>('[data-slash-command-param="userId"]');
        expect(emptyInput?.placeholder).toBe("Matrix MXID");
        expect(emptyInput?.value).toBe("");
        expect(emptyChip?.dataset.slashCommandParamType).toBe("mxid");
        expect(emptyChip?.dataset.slashCommandParamValidation).toBe("missing");

        await renderSlashInput("/ignore alice");

        const invalidInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="userId"]');
        const invalidChip = container.querySelector<HTMLElement>('[data-slash-command-param="userId"]');
        expect(invalidInput?.value).toBe("alice");
        expect(invalidChip?.dataset.slashCommandParamValidation).toBe("invalid");
    });

    it("renders a valid join preview with semantic success token and read-only hint text", async () => {
        await renderSlashInput("/join #room:example.org", {
            parameterMetadata: new Map([[
                "roomAddress",
                { state: "valid", hint: "Example Room" },
            ]]),
        });

        const input = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="roomAddress"]');
        const chip = container.querySelector<HTMLElement>('[data-slash-command-param="roomAddress"]');
        const hint = container.querySelector<HTMLElement>('[data-slash-command-param-hint="roomAddress"]');

        expect(input?.value).toBe("#room:example.org");
        expect(chip?.dataset.slashCommandParamPreview).toBe("valid");
        expect(chip?.dataset.slashCommandParamTone).toBe("success");
        expect(chip?.className).toContain("border-success");
        expect(hint?.textContent).toBe("Example Room");
    });

    it("submits on Enter from a parameter input", async () => {
        const onSubmit = vi.fn();
        await renderSlashInput("/gif cats", { onSubmit });

        const input = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="query"]');
        const enter = new KeyboardEvent("keydown", {
            key: "Enter",
            bubbles: true,
            cancelable: true,
        });

        await act(async () => {
            input?.dispatchEvent(enter);
        });

        expect(enter.defaultPrevented).toBe(true);
        expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    it("cancels slash command input with Escape when every parameter is empty", async () => {
        const onCancel = vi.fn();
        const editorRef = createRef<ComposerEditorHandle>();
        await renderSlashInput("/gif ", { editorRef, onCancel });

        await act(async () => {
            editorRef.current?.selectRange(5, 5);
        });

        const input = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="query"]');
        const escape = new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
        });

        await act(async () => {
            input?.dispatchEvent(escape);
        });

        expect(escape.defaultPrevented).toBe(true);
        expect(onCancel).toHaveBeenCalledTimes(1);
    });

    it("cancels slash command input when backspacing the last empty parameter", async () => {
        const onCancel = vi.fn();
        const editorRef = createRef<ComposerEditorHandle>();
        await renderSlashInput("/gif ", { editorRef, onCancel });

        await act(async () => {
            editorRef.current?.selectRange(5, 5);
        });

        const input = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="query"]');
        const backspace = new KeyboardEvent("keydown", {
            key: "Backspace",
            bubbles: true,
            cancelable: true,
        });

        await act(async () => {
            input?.dispatchEvent(backspace);
        });

        expect(backspace.defaultPrevented).toBe(true);
        expect(onCancel).toHaveBeenCalledTimes(1);
    });

    it("passes pasted files through to the composer attachment flow", async () => {
        const onPasteFiles = vi.fn();
        await renderSlashInput("/gif ", { onPasteFiles });

        const input = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="query"]');
        const file = new File(["image"], "image.png", { type: "image/png" });
        const paste = new Event("paste", {
            bubbles: true,
            cancelable: true,
        }) as ClipboardEvent;
        Object.defineProperty(paste, "clipboardData", {
            value: {
                files: [file],
            },
        });

        await act(async () => {
            input?.dispatchEvent(paste);
        });

        expect(paste.defaultPrevented).toBe(true);
        expect(onPasteFiles).toHaveBeenCalledWith([file]);
    });

    it("keeps focus on the reason chip while focusing and typing a multi-parameter /kick command", async () => {
        let currentValue = "/kick @alice:example.org";
        let currentCursor = currentValue.length;
        const onValueChange = vi.fn((nextValue: string, nextCursor: number) => {
            currentValue = nextValue;
            currentCursor = nextCursor;
        });

        await renderSlashInput(currentValue, { cursorPosition: currentCursor, onValueChange });

        const reasonInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="reason"]');
        expect(reasonInput).not.toBeNull();

        await act(async () => {
            reasonInput?.focus();
        });
        await renderSlashInput(currentValue, { cursorPosition: currentCursor, onValueChange });
        expect(document.activeElement).toBe(reasonInput);

        await act(async () => {
            if (reasonInput) setInputValue(reasonInput, "spamming");
        });
        expect(currentValue).toBe("/kick @alice:example.org spamming");
        expect(currentCursor).toBe(33);

        await renderSlashInput(currentValue, { cursorPosition: currentCursor, onValueChange });
        expect(document.activeElement).toBe(
            container.querySelector<HTMLInputElement>('[data-slash-command-param-input="reason"]'),
        );
        expect(container.querySelector<HTMLInputElement>('[data-slash-command-param-input="reason"]')?.value).toBe("spamming");
    });

    it("moves focus back to userId and trims trailing space on Backspace in an empty /kick reason", async () => {
        const onValueChange = vi.fn();
        const onCancel = vi.fn();
        await renderSlashInput("/kick @alice:example.org ", { cursorPosition: 25, onValueChange, onCancel });

        const userIdInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="userId"]');
        const reasonInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="reason"]');
        expect(userIdInput).not.toBeNull();
        expect(reasonInput).not.toBeNull();

        await act(async () => {
            reasonInput?.focus();
            reasonInput?.setSelectionRange(0, 0);
        });

        const backspace = new KeyboardEvent("keydown", {
            key: "Backspace",
            bubbles: true,
            cancelable: true,
        });

        await act(async () => {
            reasonInput?.dispatchEvent(backspace);
            await new Promise((resolve) => requestAnimationFrame(resolve));
        });

        expect(backspace.defaultPrevented).toBe(true);
        expect(onCancel).not.toHaveBeenCalled();
        expect(onValueChange).toHaveBeenCalledWith("/kick @alice:example.org", 24);
        expect(document.activeElement).toBe(userIdInput);
    });

    it("cancels /kick when pressing Backspace with all parameters empty", async () => {
        const onCancel = vi.fn();
        await renderSlashInput("/kick ", { cursorPosition: 6, onCancel });

        const reasonInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="reason"]');
        expect(reasonInput).not.toBeNull();

        await act(async () => {
            reasonInput?.focus();
            reasonInput?.setSelectionRange(0, 0);
        });

        const backspace = new KeyboardEvent("keydown", {
            key: "Backspace",
            bubbles: true,
            cancelable: true,
        });

        await act(async () => {
            reasonInput?.dispatchEvent(backspace);
        });

        expect(backspace.defaultPrevented).toBe(true);
        expect(onCancel).toHaveBeenCalledTimes(1);
    });

    it("preserves reason without shifting it into userId when clearing userId or typing reason first", async () => {
        let currentValue = "/kick @troll:example.org @victim:example.org was harassed";
        let currentCursor = 24;
        const onValueChange = vi.fn((nextValue: string, nextCursor: number) => {
            currentValue = nextValue;
            currentCursor = nextCursor;
        });

        await renderSlashInput(currentValue, { cursorPosition: currentCursor, onValueChange });
        const userIdInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="userId"]')!;
        await act(async () => {
            setInputValue(userIdInput, "");
        });
        expect(currentValue).toBe("/kick ");
        await renderSlashInput(currentValue, { cursorPosition: currentCursor, onValueChange });

        expect(container.querySelector<HTMLInputElement>('[data-slash-command-param-input="userId"]')?.value).toBe("");
        expect(container.querySelector<HTMLElement>('[data-slash-command-param="userId"]')?.dataset.slashCommandParamValidation).toBe("missing");
        expect(container.querySelector<HTMLInputElement>('[data-slash-command-param-input="reason"]')?.value).toBe("@victim:example.org was harassed");

        const reattachedUserIdInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="userId"]')!;
        await act(async () => {
            setInputValue(reattachedUserIdInput, "@new:example.org");
        });
        expect(currentValue).toBe("/kick @new:example.org @victim:example.org was harassed");

        currentValue = "/kick ";
        currentCursor = 6;
        await renderSlashInput(currentValue, { cursorPosition: currentCursor, onValueChange });
        const reasonInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="reason"]')!;
        await act(async () => {
            setInputValue(reasonInput, "spam");
        });
        expect(currentValue).toBe("/kick ");
        expect(container.querySelector<HTMLInputElement>('[data-slash-command-param-input="userId"]')?.value).toBe("");
        expect(container.querySelector<HTMLInputElement>('[data-slash-command-param-input="reason"]')?.value).toBe("spam");
    });

    it("does not revert Escape clear or empty-reason Backspace on same-turn select events", async () => {
        const onValueChange = vi.fn();
        await renderSlashInput("/me waves happily", { cursorPosition: 17, onValueChange });
        const actionInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="action"]')!;
        await act(async () => {
            actionInput.focus();
            actionInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        });
        expect(onValueChange).toHaveBeenLastCalledWith("/me ", 4);

        onValueChange.mockClear();
        await renderSlashInput("/kick @alice:example.org ", { cursorPosition: 25, onValueChange });
        const reasonInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="reason"]')!;
        await act(async () => {
            reasonInput.focus();
            reasonInput.setSelectionRange(0, 0);
            reasonInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
        });
        expect(onValueChange).toHaveBeenLastCalledWith("/kick @alice:example.org", 24);
    });

    it("preserves detached reason on Tab from empty userId or filled reason and seeds @ into userId", async () => {
        let currentValue = "/kick @troll:example.org spamming links";
        let currentCursor = 24;
        const onValueChange = vi.fn((nextValue: string, nextCursor: number) => {
            currentValue = nextValue;
            currentCursor = nextCursor;
        });

        await renderSlashInput(currentValue, { cursorPosition: currentCursor, onValueChange });
        const userIdInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="userId"]')!;
        await act(async () => {
            userIdInput.focus();
            setInputValue(userIdInput, "");
        });
        await renderSlashInput(currentValue, { cursorPosition: currentCursor, onValueChange });
        expect(currentValue).toBe("/kick ");
        expect(container.querySelector<HTMLInputElement>('[data-slash-command-param-input="reason"]')?.value).toBe("spamming links");

        // Tab from empty userId seeds "@" and reattaches reason.
        const tabFromUserId = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
        await act(async () => {
            container.querySelector<HTMLInputElement>('[data-slash-command-param-input="userId"]')?.dispatchEvent(tabFromUserId);
        });
        expect(tabFromUserId.defaultPrevented).toBe(true);
        expect(currentValue).toBe("/kick @ spamming links");
        expect(currentCursor).toBe(7);
        await renderSlashInput(currentValue, { cursorPosition: currentCursor, onValueChange });
        expect(container.querySelector<HTMLInputElement>('[data-slash-command-param-input="userId"]')?.value).toBe("@");
        expect(container.querySelector<HTMLInputElement>('[data-slash-command-param-input="reason"]')?.value).toBe("spamming links");
        expect(document.activeElement).toBe(container.querySelector<HTMLInputElement>('[data-slash-command-param-input="userId"]'));

        // Clear userId again, focus reason, and press Tab from reason.
        await act(async () => {
            const input = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="userId"]')!;
            setInputValue(input, "");
        });
        await renderSlashInput(currentValue, { cursorPosition: currentCursor, onValueChange });
        expect(currentValue).toBe("/kick ");
        const reasonInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="reason"]')!;
        const tabFromReason = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
        await act(async () => {
            reasonInput.focus();
            reasonInput.dispatchEvent(tabFromReason);
        });
        expect(tabFromReason.defaultPrevented).toBe(true);
        expect(currentValue).toBe("/kick @ spamming links");
        expect(currentCursor).toBe(7);
        await renderSlashInput(currentValue, { cursorPosition: currentCursor, onValueChange });
        expect(container.querySelector<HTMLInputElement>('[data-slash-command-param-input="userId"]')?.value).toBe("@");
        expect(container.querySelector<HTMLInputElement>('[data-slash-command-param-input="reason"]')?.value).toBe("spamming links");
        expect(document.activeElement).toBe(container.querySelector<HTMLInputElement>('[data-slash-command-param-input="userId"]'));
    });

    it("reattaches detached reason on external prefix insertion and discards stale detached state on command switch", async () => {
        let currentValue = "/kick @troll:example.org spamming links";
        let currentCursor = 24;
        const onValueChange = vi.fn((nextValue: string, nextCursor: number) => {
            currentValue = nextValue;
            currentCursor = nextCursor;
        });

        await renderSlashInput(currentValue, { cursorPosition: currentCursor, onValueChange });
        await act(async () => {
            const userIdInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="userId"]')!;
            setInputValue(userIdInput, "");
        });
        await renderSlashInput(currentValue, { cursorPosition: currentCursor, onValueChange });
        expect(currentValue).toBe("/kick ");

        // External prefix insertion (such as emoji picker or autocomplete inserting into userId) preserves detached reason.
        currentValue = "/kick 🔥";
        currentCursor = currentValue.length;
        await renderSlashInput(currentValue, { cursorPosition: currentCursor, onValueChange });
        expect(currentValue).toBe("/kick 🔥 spamming links");
        await renderSlashInput(currentValue, { cursorPosition: currentCursor, onValueChange });
        expect(container.querySelector<HTMLInputElement>('[data-slash-command-param-input="userId"]')?.value).toBe("🔥");
        expect(container.querySelector<HTMLInputElement>('[data-slash-command-param-input="reason"]')?.value).toBe("spamming links");

        // Enter detached state again, then switch to another command and return to /kick — stale reason must not resurrect.
        await act(async () => {
            const userIdInput = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="userId"]')!;
            setInputValue(userIdInput, "");
        });
        await renderSlashInput(currentValue, { cursorPosition: currentCursor, onValueChange });
        expect(container.querySelector<HTMLInputElement>('[data-slash-command-param-input="reason"]')?.value).toBe("spamming links");

        await renderSlashInput("/ban ", { cursorPosition: 5, onValueChange });
        await renderSlashInput("/kick ", { cursorPosition: 6, onValueChange });
        expect(container.querySelector<HTMLInputElement>('[data-slash-command-param-input="reason"]')?.value).toBe("");
    });
});
