// @vitest-environment happy-dom
import { createElement, createRef } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComposerEditorHandle } from "./composer-editor-handle";
import { ComposerInputSurface } from "./composer-input-surface";
import type { SlashCommandParameterRenderMetadataMap } from "./composer-slash-command-input";
import { defaultSlashCommandController, type SlashCommandDraft } from "./composer-slash-commands";
import type { AutocompleteOption } from "./hooks/use-composer-autocomplete";

const fetchGifSearchMock = vi.hoisted(() => vi.fn());

vi.mock("@/core/bridge/media", () => ({
  fetchGifSearch: fetchGifSearchMock,
  fetchAuthenticatedGifSearch: vi.fn(),
}));

const emojiAutocompleteOptions: AutocompleteOption[] = [
  { kind: "emoji", label: "alpha", slug: ":alpha:", meta: "Room", icon: "https://emoji.test/alpha.webp" },
  { kind: "emoji", label: "bravo", slug: ":bravo:", meta: "Room", icon: "https://emoji.test/bravo.webp" },
  { kind: "emoji", label: "charlie", slug: ":charlie:", meta: "Room", icon: "https://emoji.test/charlie.webp" },
];

const mentionAutocompleteOptions: AutocompleteOption[] = [
  { kind: "mention", label: "Bianca", slug: "@bianca:example.com", meta: "@bianca:example.com", icon: null },
  { kind: "mention", label: "Bill", slug: "@bill:example.com", meta: "@bill:example.com", icon: null },
  { kind: "mention", label: "Birdie", slug: "@birdie:example.com", meta: "@birdie:example.com", icon: null },
];

const commandAutocompleteOptions: AutocompleteOption[] = [
  { kind: "command", label: "gif", slug: "/gif", meta: "/gif [search]", icon: null },
  { kind: "command", label: "ignore", slug: "/ignore", meta: "/ignore Matrix MXID", icon: null },
  { kind: "command", label: "unignore", slug: "/unignore", meta: "/unignore Matrix MXID", icon: null },
];

function keydown(target: Element, key: string, shiftKey = false): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key,
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

function getDraft(value: string): SlashCommandDraft {
  const draft = defaultSlashCommandController.getDraft(value);
  if (!draft) throw new Error(`Expected slash command draft for ${value}`);
  return draft;
}

interface RenderSurfaceOptions {
  text?: string;
  cursorPosition?: number;
  isAutocompleteOpen?: boolean;
  isAutocompletePending?: boolean;
  autocompleteStateKind?: AutocompleteOption["kind"] | null;
  autocompleteOptions?: AutocompleteOption[];
  canSend?: boolean;
  canEditPreviousMessage?: boolean;
  compactGifPickerOpen?: boolean;
  compactGifCommandQuery?: string | null;
  slashCommandDraft?: SlashCommandDraft | null;
  slashCommandParameterMetadata?: SlashCommandParameterRenderMetadataMap;
  onSelectNextSlashCommandParameter?: () => "handled" | "submit" | false;
}

describe("ComposerInputSurface autocomplete keyboard behavior", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  async function renderSurface(options: RenderSurfaceOptions = {}) {
    const {
      text = "",
      cursorPosition = 0,
      isAutocompleteOpen = true,
      isAutocompletePending = false,
      autocompleteStateKind = "emoji",
      autocompleteOptions = emojiAutocompleteOptions,
      canSend = false,
      canEditPreviousMessage = true,
      compactGifPickerOpen = false,
      compactGifCommandQuery = null,
      slashCommandDraft = null,
      slashCommandParameterMetadata,
      onSelectNextSlashCommandParameter: selectNextSlashCommandParameter = () => false,
    } = options;
    const onApplyAutocompleteOption = vi.fn();
    const onSelectNextSlashCommandParameter = vi.fn(selectNextSlashCommandParameter);
    const onEditPreviousMessage = vi.fn();
    const onSubmit = vi.fn();

    await act(async () => {
      root.render(createElement(ComposerInputSurface, {
        editorRef: createRef<ComposerEditorHandle>(),
        text,
        cursorPosition,
        slashCommandDraft,
        roomEmoticonMap: new Map(
          autocompleteOptions
            .filter((option) => option.kind === "emoji")
            .map((option) => [option.label, option.icon ?? ""]),
        ),
        mentionLabelMap: new Map(
          autocompleteOptions
            .filter((option) => option.kind === "mention")
            .map((option) => [option.slug, option.label]),
        ),
        isAutocompleteOpen,
        isAutocompletePending,
        isSingleLine: true,
        autocompleteStateKind,
        autocompleteOptions,
        showCounter: false,
        charsLeft: 2000,
        emojiPickerOpen: false,
        gifPickerOpen: false,
        compactGifPickerOpen,
        compactGifCommandQuery,
        emojiPickerButtonRef: createRef<HTMLButtonElement>(),
        emojiPickerRef: createRef<HTMLDivElement>(),
        gifPickerButtonRef: createRef<HTMLButtonElement>(),
        gifPickerRef: createRef<HTMLDivElement>(),
        attachmentInputRef: createRef<HTMLInputElement>(),
        effectiveEmojiEntries: [],
        showGifPickerButton: false,
        gifPickerEnabled: false,
        remoteGifSearchEnabled: false,
        gifSearchUrl: null,
        customGifResults: [],
        isUploadingAttachment: false,
        canSend,
        isSending: false,
        canEditPreviousMessage,
        slashCommandParameterMetadata,
        onValueChange: vi.fn(),
        onSubmit,
        onEditPreviousMessage,
        onAttachmentInputChange: vi.fn(),
        onPasteFiles: vi.fn(),
        onApplyAutocompleteOption,
        onSelectNextSlashCommandParameter,
        onToggleGifPicker: vi.fn(),
        onToggleEmojiPicker: vi.fn(),
        onSelectEmoji: vi.fn(),
        onSelectGif: vi.fn().mockResolvedValue(undefined),
        onSelectCompactGif: vi.fn().mockResolvedValue(undefined),
      }));
    });

    return { onApplyAutocompleteOption, onSelectNextSlashCommandParameter, onEditPreviousMessage, onSubmit };
  }

  it.each([true, false])("restores a command draft after loading while the editor has focus=%s", async (editorFocused) => {
    await renderSurface({ isAutocompleteOpen: false, canSend: true });
    const editor = container.querySelector<HTMLElement>('[data-command-target="composer-input"]')!;
    const sendButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .find((candidate) => candidate.getAttribute("aria-label") === "Send")!;
    (editorFocused ? editor : sendButton).focus();
    const text = "/join #general:example.org";
    await renderSurface({ text, cursorPosition: 10, slashCommandDraft: getDraft(text), isAutocompleteOpen: false, canSend: true });
    const input = container.querySelector<HTMLInputElement>('[data-slash-command-param-input="roomAddress"]')!;
    expect(document.activeElement).toBe(editorFocused ? input : sendButton);
    if (!editorFocused) await act(async () => input.focus());
    expect([input.selectionStart, input.selectionEnd]).toEqual([4, 4]);
  });

  it("accepts the selected autocomplete option with Tab", async () => {
    const { onApplyAutocompleteOption } = await renderSurface();

    const editor = container.querySelector<HTMLElement>('[data-command-target="composer-input"]');
    const options = Array.from(container.querySelectorAll<HTMLButtonElement>("[data-composer-autocomplete-option]"));
    expect(editor).not.toBeNull();
    expect(options).toHaveLength(3);

    editor?.focus();
    const tabFromEditor = keydown(editor!, "Tab");
    expect(tabFromEditor.defaultPrevented).toBe(true);
    expect(onApplyAutocompleteOption).toHaveBeenCalledWith(emojiAutocompleteOptions[0]);

    options[1]?.focus();
    const tabFromFocusedOption = keydown(options[1]!, "Tab");
    expect(tabFromFocusedOption.defaultPrevented).toBe(true);
    expect(onApplyAutocompleteOption).toHaveBeenLastCalledWith(emojiAutocompleteOptions[1]);

    editor?.focus();
    const shiftTabFromEditor = keydown(editor!, "Tab", true);
    expect(shiftTabFromEditor.defaultPrevented).toBe(false);
    expect(onApplyAutocompleteOption).toHaveBeenCalledTimes(2);
  });

  it("accepts the selected autocomplete option with Enter", async () => {
    const cases = [
      { kind: "emoji" as const, options: emojiAutocompleteOptions },
      { kind: "mention" as const, options: mentionAutocompleteOptions },
      { kind: "command" as const, options: commandAutocompleteOptions },
    ];

    for (const testCase of cases) {
      const { onApplyAutocompleteOption, onSubmit } = await renderSurface({
        autocompleteStateKind: testCase.kind,
        autocompleteOptions: testCase.options,
        canSend: true,
      });

      const editor = container.querySelector<HTMLElement>('[data-command-target="composer-input"]');
      const options = Array.from(container.querySelectorAll<HTMLButtonElement>("[data-composer-autocomplete-option]"));
      expect(editor).not.toBeNull();
      expect(options).toHaveLength(3);

      editor?.focus();
      const enterFromEditor = keydown(editor!, "Enter");
      expect(enterFromEditor.defaultPrevented).toBe(true);
      expect(onApplyAutocompleteOption).toHaveBeenCalledWith(testCase.options[0]);
      expect(onSubmit).not.toHaveBeenCalled();

      options[2]?.focus();
      const enterFromFocusedOption = keydown(options[2]!, "Enter");
      expect(enterFromFocusedOption.defaultPrevented).toBe(true);
      expect(onApplyAutocompleteOption).toHaveBeenLastCalledWith(testCase.options[2]);
      expect(onSubmit).not.toHaveBeenCalled();
    }
  });

  it("does not submit while mention autocomplete is pending", async () => {
    const { onApplyAutocompleteOption, onSubmit } = await renderSurface({
      text: "@bi",
      cursorPosition: 3,
      isAutocompleteOpen: false,
      isAutocompletePending: true,
      autocompleteStateKind: "mention",
      autocompleteOptions: [],
      canSend: true,
      canEditPreviousMessage: false,
    });

    const editor = container.querySelector<HTMLElement>('[data-command-target="composer-input"]');
    expect(editor).not.toBeNull();

    editor?.focus();
    const enter = keydown(editor!, "Enter");

    expect(enter.defaultPrevented).toBe(true);
    expect(onApplyAutocompleteOption).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("cycles Up and Down arrows through autocomplete options", async () => {
    const { onEditPreviousMessage } = await renderSurface();

    const editor = container.querySelector<HTMLElement>('[data-command-target="composer-input"]');
    const options = Array.from(container.querySelectorAll<HTMLButtonElement>("[data-composer-autocomplete-option]"));
    expect(editor).not.toBeNull();
    expect(options).toHaveLength(3);

    editor?.focus();
    const arrowDownFromEditor = keydown(editor!, "ArrowDown");
    expect(arrowDownFromEditor.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(options[0]);

    const arrowUpFromFirst = keydown(options[0]!, "ArrowUp");
    expect(arrowUpFromFirst.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(options[2]);

    const arrowDownFromLast = keydown(options[2]!, "ArrowDown");
    expect(arrowDownFromLast.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(options[0]);
    expect(onEditPreviousMessage).not.toHaveBeenCalled();
  });

  it("selects the next slash command parameter with Tab when autocomplete is closed", async () => {
    const { onSelectNextSlashCommandParameter } = await renderSurface({
      text: "/ignore ",
      cursorPosition: 8,
      isAutocompleteOpen: false,
      autocompleteStateKind: null,
      autocompleteOptions: [],
      onSelectNextSlashCommandParameter: () => "handled",
    });

    const editor = container.querySelector<HTMLElement>('[data-command-target="composer-input"]');
    expect(editor).not.toBeNull();

    editor?.focus();
    const tab = keydown(editor!, "Tab");

    expect(tab.defaultPrevented).toBe(true);
    expect(onSelectNextSlashCommandParameter).toHaveBeenCalledTimes(1);
  });

  it("selects the slash command parameter with Tab while the compact GIF picker is empty", async () => {
    const { onSelectNextSlashCommandParameter } = await renderSurface({
      text: "/gif ",
      cursorPosition: 5,
      isAutocompleteOpen: false,
      autocompleteStateKind: null,
      autocompleteOptions: [],
      compactGifPickerOpen: true,
      compactGifCommandQuery: "",
      onSelectNextSlashCommandParameter: () => "handled",
    });

    const editor = container.querySelector<HTMLElement>('[data-command-target="composer-input"]');
    expect(editor).not.toBeNull();

    editor?.focus();
    const tab = keydown(editor!, "Tab");

    expect(tab.defaultPrevented).toBe(true);
    expect(onSelectNextSlashCommandParameter).toHaveBeenCalledTimes(1);
  });

  it("submits with Tab when the last slash command parameter is complete", async () => {
    const { onSelectNextSlashCommandParameter, onSubmit } = await renderSurface({
      text: "/ignore @alice:example.org",
      cursorPosition: 26,
      isAutocompleteOpen: false,
      autocompleteStateKind: null,
      autocompleteOptions: [],
      canSend: true,
      onSelectNextSlashCommandParameter: () => "submit",
    });

    const editor = container.querySelector<HTMLElement>('[data-command-target="composer-input"]');
    expect(editor).not.toBeNull();

    editor?.focus();
    const tab = keydown(editor!, "Tab");

    expect(tab.defaultPrevented).toBe(true);
    expect(onSelectNextSlashCommandParameter).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("renders join preview metadata on the slash command parameter", async () => {
    await renderSurface({
      text: "/join #room:example.org",
      cursorPosition: 23,
      isAutocompleteOpen: false,
      autocompleteStateKind: null,
      autocompleteOptions: [],
      canSend: true,
      slashCommandDraft: getDraft("/join #room:example.org"),
      slashCommandParameterMetadata: new Map([[
        "roomAddress",
        { state: "valid", hint: "Example Room" },
      ]]),
    });

    const chip = container.querySelector<HTMLElement>('[data-slash-command-param="roomAddress"]');
    const hint = container.querySelector<HTMLElement>('[data-slash-command-param-hint="roomAddress"]');

    expect(chip?.dataset.slashCommandParamPreview).toBe("valid");
    expect(chip?.className).toContain("border-success");
    expect(hint?.textContent).toBe("Example Room");
  });

  it("starts previous message editing with ArrowUp when autocomplete is closed", async () => {
    const onEditPreviousMessage = vi.fn();

    await act(async () => {
      root.render(createElement(ComposerInputSurface, {
        editorRef: createRef<ComposerEditorHandle>(),
        text: "",
        cursorPosition: 0,
        slashCommandDraft: null,
        roomEmoticonMap: new Map(),
        mentionLabelMap: new Map(),
        isAutocompleteOpen: false,
        isAutocompletePending: false,
        isSingleLine: true,
        autocompleteStateKind: null,
        autocompleteOptions: [],
        showCounter: false,
        charsLeft: 2000,
        emojiPickerOpen: false,
        gifPickerOpen: false,
        compactGifPickerOpen: false,
        compactGifCommandQuery: null,
        emojiPickerButtonRef: createRef<HTMLButtonElement>(),
        emojiPickerRef: createRef<HTMLDivElement>(),
        gifPickerButtonRef: createRef<HTMLButtonElement>(),
        gifPickerRef: createRef<HTMLDivElement>(),
        attachmentInputRef: createRef<HTMLInputElement>(),
        effectiveEmojiEntries: [],
        showGifPickerButton: false,
        gifPickerEnabled: false,
        remoteGifSearchEnabled: false,
        gifSearchUrl: null,
        customGifResults: [],
        isUploadingAttachment: false,
        canSend: false,
        isSending: false,
        canEditPreviousMessage: true,
        onValueChange: vi.fn(),
        onSubmit: vi.fn(),
        onEditPreviousMessage,
        onAttachmentInputChange: vi.fn(),
        onPasteFiles: vi.fn(),
        onApplyAutocompleteOption: vi.fn(),
        onSelectNextSlashCommandParameter: vi.fn(() => false as const),
        onToggleGifPicker: vi.fn(),
        onToggleEmojiPicker: vi.fn(),
        onSelectEmoji: vi.fn(),
        onSelectGif: vi.fn().mockResolvedValue(undefined),
        onSelectCompactGif: vi.fn().mockResolvedValue(undefined),
      }));
    });

    const editor = container.querySelector<HTMLElement>('[data-command-target="composer-input"]');
    expect(editor).not.toBeNull();

    const arrowUp = keydown(editor!, "ArrowUp");
    expect(arrowUp.defaultPrevented).toBe(true);
    expect(onEditPreviousMessage).toHaveBeenCalledTimes(1);
  });

  it("sends the first compact GIF result with Tab", async () => {
    vi.useFakeTimers();
    const onSelectCompactGif = vi.fn().mockResolvedValue(undefined);
    fetchGifSearchMock.mockReset();
    fetchGifSearchMock.mockResolvedValue({
      outcome: "response",
      status: 200,
      body: JSON.stringify({
        next: null,
        results: [
          {
            media_formats: {
              tinygif: { url: "https://tenor.test/goku-preview.gif", size: 1 },
              gif: {
                url: "https://gif.test/goku-full.gif",
                dims: [320, 180],
                size: 120000,
              },
            },
          },
        ],
      }),
    });

    await act(async () => {
      root.render(createElement(ComposerInputSurface, {
        editorRef: createRef<ComposerEditorHandle>(),
        text: "/gif goku",
        cursorPosition: 9,
        slashCommandDraft: null,
        roomEmoticonMap: new Map(),
        mentionLabelMap: new Map(),
        isAutocompleteOpen: false,
        isAutocompletePending: false,
        isSingleLine: true,
        autocompleteStateKind: null,
        autocompleteOptions: [],
        showCounter: false,
        charsLeft: 2000,
        emojiPickerOpen: false,
        gifPickerOpen: false,
        compactGifPickerOpen: true,
        compactGifCommandQuery: "goku",
        emojiPickerButtonRef: createRef<HTMLButtonElement>(),
        emojiPickerRef: createRef<HTMLDivElement>(),
        gifPickerButtonRef: createRef<HTMLButtonElement>(),
        gifPickerRef: createRef<HTMLDivElement>(),
        attachmentInputRef: createRef<HTMLInputElement>(),
        effectiveEmojiEntries: [],
        showGifPickerButton: true,
        gifPickerEnabled: true,
        remoteGifSearchEnabled: true,
        gifSearchUrl: "https://tenor.test",
        customGifResults: [],
        isUploadingAttachment: false,
        canSend: false,
        isSending: false,
        canEditPreviousMessage: false,
        onValueChange: vi.fn(),
        onSubmit: vi.fn(),
        onEditPreviousMessage: vi.fn(),
        onAttachmentInputChange: vi.fn(),
        onPasteFiles: vi.fn(),
        onApplyAutocompleteOption: vi.fn(),
        onSelectNextSlashCommandParameter: vi.fn(() => false as const),
        onToggleGifPicker: vi.fn(),
        onToggleEmojiPicker: vi.fn(),
        onSelectEmoji: vi.fn(),
        onSelectGif: vi.fn().mockResolvedValue(undefined),
        onSelectCompactGif,
      }));
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    await vi.waitFor(() => {
      expect(container.querySelectorAll("[data-composer-compact-gif-option]")).toHaveLength(1);
    });

    const editor = container.querySelector<HTMLElement>('[data-command-target="composer-input"]');
    expect(editor).not.toBeNull();

    editor?.focus();
    const tab = keydown(editor!, "Tab");

    expect(tab.defaultPrevented).toBe(true);
    await vi.waitFor(() => {
      expect(onSelectCompactGif).toHaveBeenCalledWith(expect.objectContaining({
        fullResUrl: "https://gif.test/goku-full.gif",
        previewUrl: "https://tenor.test/goku-preview.gif",
      }));
    });
  });
});
