// @vitest-environment happy-dom
import { createElement, createRef } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LexicalComposerEditor } from "./lexical-composer-editor";
import { getCursorOffset } from "./composer-editor-dom";
import type { ComposerEditorHandle } from "./composer-editor-handle";
import { DEFAULT_URL_CLEANUP_POLICY as on, DISABLED_URL_CLEANUP_POLICY as off } from "../../model/url-cleanup/policy";

describe("LexicalComposerEditor keyboard behavior", () => {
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

  it("leaves Tab and arrow keys to native browser behavior", async () => {
    await act(async () => {
      root.render(createElement(LexicalComposerEditor, {
        value: "",
        cursorPosition: 0,
        maxLength: 2000,
        roomEmoticonMap: new Map(),
        mentionLabelMap: new Map(),
        isEmpty: true,
        isSingleLine: true,
        onValueChange: vi.fn(),
        onSubmit: vi.fn(),
        onPasteFiles: vi.fn(),
      }));
    });

    const editor = container.querySelector('[contenteditable="true"]');
    expect(editor).not.toBeNull();

    const tabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    const shiftTabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    const arrowDownEvent = new KeyboardEvent("keydown", {
      key: "ArrowDown",
      bubbles: true,
      cancelable: true,
    });
    const arrowUpEvent = new KeyboardEvent("keydown", {
      key: "ArrowUp",
      bubbles: true,
      cancelable: true,
    });

    await act(async () => {
      editor?.dispatchEvent(tabEvent);
      editor?.dispatchEvent(shiftTabEvent);
      editor?.dispatchEvent(arrowDownEvent);
      editor?.dispatchEvent(arrowUpEvent);
    });

    expect(tabEvent.defaultPrevented).toBe(false);
    expect(shiftTabEvent.defaultPrevented).toBe(false);
    expect(arrowDownEvent.defaultPrevented).toBe(false);
    expect(arrowUpEvent.defaultPrevented).toBe(false);
  });

  it("does not report the empty editor filler break as a newline", async () => {
    const onValueChange = vi.fn();

    await act(async () => {
      root.render(createElement(LexicalComposerEditor, {
        value: "",
        cursorPosition: 0,
        maxLength: 2000,
        roomEmoticonMap: new Map(),
        mentionLabelMap: new Map(),
        isEmpty: true,
        isSingleLine: true,
        onValueChange,
        onSubmit: vi.fn(),
        onPasteFiles: vi.fn(),
      }));
    });

    const editor = container.querySelector<HTMLElement>('[contenteditable="true"]');
    expect(editor).not.toBeNull();
    editor?.replaceChildren(document.createElement("br"));

    await act(async () => {
      editor?.focus();
      document.dispatchEvent(new Event("selectionchange"));
    });

    expect(onValueChange).not.toHaveBeenCalled();
  });

  it("restores the saved caret in identical multiline text and reports a caret-only move", async () => {
    const onValueChange = vi.fn();
    const value = "ab\ncd";
    const render = (cursorPosition: number) => act(async () => root.render(createElement(LexicalComposerEditor, {
      value, cursorPosition, maxLength: 2000, roomEmoticonMap: new Map(), mentionLabelMap: new Map(),
      isEmpty: false, isSingleLine: false, onValueChange, onSubmit: vi.fn(), onPasteFiles: vi.fn(),
    })));
    await render(1);
    const editor = container.querySelector<HTMLElement>('[contenteditable="true"]')!;
    editor.focus();
    expect(getCursorOffset(editor)).toBe(1);
    await render(3);
    const selection = window.getSelection()!;
    expect(getCursorOffset(editor)).toBe(3);
    expect(selection.focusNode).toBe(editor);
    expect(editor.childNodes[selection.focusOffset - 1]?.nodeName).toBe("BR");
    await act(async () => {
      selection.collapse(editor.lastChild!, 1);
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(onValueChange).toHaveBeenCalledExactlyOnceWith(value, 4);
  });

  it("preserves newlines when pasting plain text", async () => {
    const onValueChange = vi.fn();
    const editorRef = createRef<ComposerEditorHandle>();
    const pastedText = "**Added**\n- One\n- Two\n\n**Changed**\n- Three";

    await act(async () => {
      root.render(createElement(LexicalComposerEditor, {
        ref: editorRef,
        value: "Notes:",
        cursorPosition: 6,
        maxLength: 2000,
        roomEmoticonMap: new Map(),
        mentionLabelMap: new Map(),
        isEmpty: false,
        isSingleLine: true,
        onValueChange,
        onSubmit: vi.fn(),
        onPasteFiles: vi.fn(),
      }));
    });

    const editor = container.querySelector<HTMLElement>('[contenteditable="true"]');
    expect(editor).not.toBeNull();

    await act(async () => {
      editorRef.current?.selectRange(6, 6);
    });

    const paste = new Event("paste", {
      bubbles: true,
      cancelable: true,
    }) as ClipboardEvent;
    Object.defineProperty(paste, "clipboardData", {
      value: {
        files: [],
        items: [],
        getData: vi.fn(() => pastedText),
      },
    });

    await act(async () => {
      editor?.dispatchEvent(paste);
    });

    expect(paste.defaultPrevented).toBe(true);
    expect(onValueChange).toHaveBeenCalledWith(`Notes:${pastedText}`, 6 + pastedText.length);
  });

  it.each([
    { value: "🙂 ", start: 3, end: 3, policy: on, expected: "🙂 https://example.org/?id=42" },
    { value: "`code: `", start: 7, end: 7, policy: on, expected: "`code: https://example.org/?id=42&utm_source=x`" },
    { value: "/join ", start: 6, end: 6, policy: on, expected: "/join https://example.org/?id=42&utm_source=x" },
    { value: "replace this", start: 0, end: 12, policy: off, expected: "https://example.org/?id=42&utm_source=x" },
  ])("applies paste policy in the draft context: $value", async ({ value, start, end, policy, expected }) => {
    const onValueChange = vi.fn();
    const editorRef = createRef<ComposerEditorHandle>();
    await act(async () => {
      root.render(createElement(LexicalComposerEditor, {
        ref: editorRef, value, cursorPosition: start, urlCleanupPolicy: policy,
        maxLength: 2000, roomEmoticonMap: new Map(), mentionLabelMap: new Map(),
        isEmpty: false, isSingleLine: true, onValueChange, onSubmit: vi.fn(), onPasteFiles: vi.fn(),
      }));
      editorRef.current?.selectRange(start, end);
    });
    await act(async () => { editorRef.current?.selectRange(start, end); });
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: {
      files: [], items: [], getData: () => "https://example.org/?id=42&utm_source=x",
    } });
    await act(async () => { container.querySelector('[contenteditable="true"]')?.dispatchEvent(event); });
    expect(onValueChange).toHaveBeenLastCalledWith(expected, expected.length - (value.endsWith("`") ? 1 : 0));
  });

  it("keeps file paste ahead of text URL cleanup", async () => {
    const onValueChange = vi.fn();
    const onPasteFiles = vi.fn();
    const file = new File(["fixture"], "image.png", { type: "image/png" });
    await act(async () => {
      root.render(createElement(LexicalComposerEditor, {
        value: "", cursorPosition: 0, maxLength: 2000,
        roomEmoticonMap: new Map(), mentionLabelMap: new Map(), isEmpty: true, isSingleLine: true,
        onValueChange, onSubmit: vi.fn(), onPasteFiles,
      }));
    });
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: {
      files: [file], items: [], getData: () => "https://example.org/?utm_source=x",
    } });
    await act(async () => { container.querySelector('[contenteditable="true"]')?.dispatchEvent(event); });
    expect(onPasteFiles).toHaveBeenCalledExactlyOnceWith([file]);
    expect(onValueChange).not.toHaveBeenCalled();
  });
});
