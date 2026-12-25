import { scopedEmoticonUrl } from "@/shared/media-thumbnail-cache-url";
import type { GifSearchAuthMode } from "@/core/types";
import { autocompleteKeys, composerKeys, gifKeys, slashKeys } from "../timeline-shortcuts";
import { useCallback, useId, useLayoutEffect, useMemo, useRef, type ChangeEvent, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { ComposerAttachmentPicker } from "./composer-attachment-picker";
import { useTranslation } from "react-i18next";
import type { ComposerEditorHandle } from "./composer-editor-handle";
import { LexicalComposerEditor } from "./lexical-composer-editor";
import { ComposerSlashCommandInput, type SlashCommandParameterRenderMetadataMap } from "./composer-slash-command-input";
import { ChatEmojiPicker } from "./chat-emoji-picker";
import { CompactGifPicker, GifPicker, type GifSearchResult } from "./gif-picker";
import { ComposerActionButtons, type ComposerPrimaryAction } from "./composer-action-buttons";
import { ComposerAutocompleteList } from "./composer-autocomplete-list";
import type { EffectiveEmoticonEntry } from "../emoticons/room-emoticon-utils";
import type { AutocompleteOption } from "./hooks/use-composer-autocomplete";
import type { SlashCommandDraft } from "./composer-slash-commands";
import type { UrlCleanupPolicy } from "../../model/url-cleanup/policy";

type SlashCommandParameterAdvanceResult = "handled" | "submit" | false;

interface ComposerInputSurfaceProps {
  clientId?: string;
  urlCleanupPolicy?: UrlCleanupPolicy;
  editorRef: RefObject<ComposerEditorHandle | null>;
  text: string;
  cursorPosition: number;
  slashCommandDraft: SlashCommandDraft | null;
  slashCommandParameterMetadata?: SlashCommandParameterRenderMetadataMap;
  primaryAction?: ComposerPrimaryAction | null;
  slashCommandOverlay?: ReactNode;
  onBeforeSlashCancel?: () => boolean;
  onShiftSlashSubmit?: () => boolean;
  roomEmoticonMap: ReadonlyMap<string, string>;
  mentionLabelMap: ReadonlyMap<string, string>;
  isAutocompleteOpen: boolean;
  isAutocompletePending: boolean;
  isSingleLine: boolean;
  autocompleteStateKind: "emoji" | "mention" | "command" | null;
  autocompleteOptions: AutocompleteOption[];
  showCounter: boolean;
  charsLeft: number;
  emojiPickerOpen: boolean;
  gifPickerOpen: boolean;
  compactGifPickerOpen: boolean;
  compactGifCommandQuery: string | null;
  emojiPickerButtonRef: RefObject<HTMLButtonElement | null>;
  emojiPickerRef: RefObject<HTMLDivElement | null>;
  gifPickerButtonRef: RefObject<HTMLButtonElement | null>;
  gifPickerRef: RefObject<HTMLDivElement | null>;
  attachmentInputRef: RefObject<HTMLInputElement | null>;
  attachmentTargetKey?: string;
  attachmentOptions?: { label: string; accept?: string; multiple: boolean; disabled: boolean };
  readOnly?: boolean;
  gifSendDisabled?: boolean;
  placeholder?: string;
  sendLabel?: string;
  effectiveEmojiEntries: EffectiveEmoticonEntry[];
  showGifPickerButton: boolean;
  gifPickerEnabled: boolean;
  remoteGifSearchEnabled: boolean;
  gifSearchUrl: string | null;
  gifSearchAuthMode?: GifSearchAuthMode;
  gifSearchMatrixAuth?: boolean;
  customGifResults: GifSearchResult[];
  isUploadingAttachment: boolean;
  canSend: boolean;
  isSending: boolean;
  canEditPreviousMessage: boolean;
  onValueChange: (nextValue: string, nextCursorPosition: number) => void;
  onSubmit: () => void;
  onEditPreviousMessage: () => void;
  onAttachmentInputChange: (event: ChangeEvent<HTMLInputElement>) => void;
  onPasteFiles: (files: File[]) => void;
  onApplyAutocompleteOption: (option: AutocompleteOption) => void;
  onSelectNextSlashCommandParameter: () => SlashCommandParameterAdvanceResult;
  onToggleGifPicker: () => void;
  onToggleEmojiPicker: () => void;
  onSelectEmoji: (value: string) => void;
  onSelectGif: (gif: GifSearchResult) => Promise<void>;
  onSelectCompactGif: (gif: GifSearchResult) => Promise<void>;
}

function getNextAutocompleteOptionIndex(
  optionIndex: number,
  optionCount: number,
  key: string,
) {
  if (key === "ArrowUp") {
    if (optionIndex <= 0) return optionCount - 1;
    return optionIndex - 1;
  }

  return (optionIndex + 1) % optionCount;
}

function getComposerCounterClass(showGifPickerButton: boolean, charsLeft: number) {
  const rightClass = showGifPickerButton ? "right-[5.75rem]" : "right-[3.75rem]";
  let toneClass = "text-muted-foreground";

  if (charsLeft <= 0) {
    toneClass = "text-destructive";
  } else if (charsLeft <= 50) {
    toneClass = "text-warning";
  }

  return `absolute ${rightClass} bottom-2 text-xs tabular-nums ${toneClass}`;
}

function canAcceptAutocompleteWithEnter(kind: ComposerInputSurfaceProps["autocompleteStateKind"]) {
  return kind !== null;
}

interface ComposerKeyboardContext {
  surface: HTMLDivElement;
  target: HTMLElement;
  editor: HTMLElement;
  isEditorTarget: boolean;
}

function getComposerKeyboardContext(
  surface: HTMLDivElement | null,
  target: EventTarget | null,
): ComposerKeyboardContext | null {
  if (!surface || !(target instanceof HTMLElement)) return null;

  const editor = surface.querySelector<HTMLElement>('[data-command-target="composer-input"]');
  if (!editor) return null;

  return {
    surface,
    target,
    editor,
    isEditorTarget: target === editor || editor.contains(target),
  };
}

function isPlainKeyboardEvent(event: KeyboardEvent<HTMLDivElement>) {
  return !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.nativeEvent.isComposing
    && event.nativeEvent.keyCode !== 229;
}

function getContainedOptionIndex(options: HTMLButtonElement[], target: HTMLElement): number {
  return options.findIndex((option) => option === target || option.contains(target));
}

function getActiveOptionIndex(
  context: ComposerKeyboardContext,
  selector: string,
): { options: HTMLButtonElement[]; optionIndex: number; resolvedOptionIndex: number } | null {
  const options = Array.from(context.surface.querySelectorAll<HTMLButtonElement>(selector));
  const optionIndex = getContainedOptionIndex(options, context.target);
  if (!context.isEditorTarget && optionIndex < 0) return null;
  return { options, optionIndex, resolvedOptionIndex: optionIndex >= 0 ? optionIndex : 0 };
}

function handleAutocompleteEnterCapture(
  event: KeyboardEvent<HTMLDivElement>,
  context: ComposerKeyboardContext,
  autocompleteStateKind: ComposerInputSurfaceProps["autocompleteStateKind"],
  autocompleteOptions: AutocompleteOption[],
  isAutocompleteOpen: boolean,
  isAutocompletePending: boolean,
  onApplyAutocompleteOption: (option: AutocompleteOption) => void,
): boolean {
  if (
    event.key !== "Enter"
    || !isPlainKeyboardEvent(event)
    || !canAcceptAutocompleteWithEnter(autocompleteStateKind)
    || (!isAutocompleteOpen && !isAutocompletePending)
  ) {
    return false;
  }

  const activeOption = getActiveOptionIndex(context, "[data-composer-autocomplete-option]");
  if (!activeOption) return false;

  const selectedOption = autocompleteOptions[activeOption.resolvedOptionIndex];
  if (!selectedOption) {
    if (isAutocompletePending) {
      event.preventDefault();
      event.stopPropagation();
      return true;
    }
    return false;
  }

  event.preventDefault();
  event.stopPropagation();
  onApplyAutocompleteOption(selectedOption);
  return true;
}

function handleEditShortcutKeyDown(
  event: KeyboardEvent<HTMLDivElement>,
  context: ComposerKeyboardContext,
  isAutocompleteOpen: boolean,
  canEditPreviousMessage: boolean,
  onEditPreviousMessage: () => void,
): boolean {
  if (
    event.key !== composerKeys.editPrevious
    || isAutocompleteOpen
    || !canEditPreviousMessage
    || !context.isEditorTarget
    || !isPlainKeyboardEvent(event)
  ) {
    return false;
  }

  event.preventDefault();
  onEditPreviousMessage();
  return true;
}

function handleSlashParameterKeyDown(
  event: KeyboardEvent<HTMLDivElement>,
  context: ComposerKeyboardContext,
  isAutocompleteOpen: boolean,
  isCompactGifPickerOpen: boolean,
  onSelectNextSlashCommandParameter: () => SlashCommandParameterAdvanceResult,
  onSubmit: () => void,
): boolean {
  if (
    isAutocompleteOpen
    || event.key !== slashKeys.advance
    || !context.isEditorTarget
    || !isPlainKeyboardEvent(event)
  ) {
    return false;
  }

  const result = onSelectNextSlashCommandParameter();
  if (result === "handled") {
    event.preventDefault();
    event.stopPropagation();
    return true;
  }
  if (result === "submit" && !isCompactGifPickerOpen) {
    event.preventDefault();
    event.stopPropagation();
    onSubmit();
    return true;
  }

  return false;
}

function handleCompactGifPickerKeyDown(
  event: KeyboardEvent<HTMLDivElement>,
  context: ComposerKeyboardContext,
  isCompactGifPickerOpen: boolean,
): boolean {
  if (
    !isCompactGifPickerOpen
    || event.key !== gifKeys.choose
    || !isPlainKeyboardEvent(event)
  ) {
    return false;
  }

  const activeOption = getActiveOptionIndex(context, "[data-composer-compact-gif-option]");
  if (!activeOption || activeOption.options.length === 0) return false;

  event.preventDefault();
  activeOption.options[activeOption.resolvedOptionIndex]?.click();
  return true;
}

function handleAutocompleteNavigationKeyDown(
  event: KeyboardEvent<HTMLDivElement>,
  context: ComposerKeyboardContext,
  autocompleteOptions: AutocompleteOption[],
  isAutocompleteOpen: boolean,
  onApplyAutocompleteOption: (option: AutocompleteOption) => void,
): boolean {
  if (!isAutocompleteOpen) return false;
  if (event.key !== "Tab" && event.key !== autocompleteKeys.next && event.key !== autocompleteKeys.previous) return false;
  if (event.key === "Tab" && event.shiftKey) return false;

  const activeOption = getActiveOptionIndex(context, "[data-composer-autocomplete-option]");
  if (!activeOption || activeOption.options.length === 0) return false;

  event.preventDefault();

  if (event.key === "Tab") {
    const selectedOption = autocompleteOptions[activeOption.resolvedOptionIndex];
    if (selectedOption) onApplyAutocompleteOption(selectedOption);
    return true;
  }

  const nextOptionIndex = getNextAutocompleteOptionIndex(
    activeOption.optionIndex,
    activeOption.options.length,
    event.key,
  );
  activeOption.options[nextOptionIndex]?.focus();
  return true;
}

function useComposerAutocompleteKeyboard(
  isAutocompleteOpen: boolean,
  isAutocompletePending: boolean,
  autocompleteStateKind: "emoji" | "mention" | "command" | null,
  autocompleteOptions: AutocompleteOption[],
  isCompactGifPickerOpen: boolean,
  onApplyAutocompleteOption: (option: AutocompleteOption) => void,
  onSelectNextSlashCommandParameter: () => SlashCommandParameterAdvanceResult,
  onSubmit: () => void,
  canEditPreviousMessage: boolean,
  onEditPreviousMessage: () => void,
) {
  const surfaceRef = useRef<HTMLDivElement | null>(null);

  const onKeyDownCapture = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    const context = getComposerKeyboardContext(surfaceRef.current, event.target);
    if (!context) return;

    handleAutocompleteEnterCapture(
      event,
      context,
      autocompleteStateKind,
      autocompleteOptions,
      isAutocompleteOpen,
      isAutocompletePending,
      onApplyAutocompleteOption,
    );
  }, [
    autocompleteOptions,
    autocompleteStateKind,
    isAutocompleteOpen,
    isAutocompletePending,
    onApplyAutocompleteOption,
  ]);

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    const context = getComposerKeyboardContext(surfaceRef.current, event.target);
    if (!context) return;

    if (handleEditShortcutKeyDown(
      event,
      context,
      isAutocompleteOpen,
      canEditPreviousMessage,
      onEditPreviousMessage,
    )) return;

    if (handleSlashParameterKeyDown(
      event,
      context,
      isAutocompleteOpen,
      isCompactGifPickerOpen,
      onSelectNextSlashCommandParameter,
      onSubmit,
    )) return;

    if (handleCompactGifPickerKeyDown(
      event,
      context,
      isCompactGifPickerOpen,
    )) return;

    handleAutocompleteNavigationKeyDown(
      event,
      context,
      autocompleteOptions,
      isAutocompleteOpen,
      onApplyAutocompleteOption,
    );
  }, [
    autocompleteOptions,
    canEditPreviousMessage,
    isAutocompleteOpen,
    isCompactGifPickerOpen,
    onApplyAutocompleteOption,
    onEditPreviousMessage,
    onSelectNextSlashCommandParameter,
    onSubmit,
  ]);

  return { surfaceRef, onKeyDown, onKeyDownCapture };
}

export function ComposerInputSurface({
  clientId,
  urlCleanupPolicy,
  editorRef,
  text,
  cursorPosition,
  slashCommandDraft,
  slashCommandParameterMetadata,
  primaryAction = null,
  slashCommandOverlay = null,
  onBeforeSlashCancel,
  onShiftSlashSubmit,
  roomEmoticonMap,
  mentionLabelMap,
  isAutocompleteOpen,
  isAutocompletePending,
  isSingleLine,
  autocompleteStateKind,
  autocompleteOptions,
  showCounter,
  charsLeft,
  emojiPickerOpen,
  gifPickerOpen,
  compactGifPickerOpen,
  compactGifCommandQuery,
  emojiPickerButtonRef,
  emojiPickerRef,
  gifPickerButtonRef,
  gifPickerRef,
  attachmentInputRef,
  attachmentTargetKey,
  attachmentOptions,
  readOnly,
  gifSendDisabled,
  placeholder,
  sendLabel,
  effectiveEmojiEntries,
  showGifPickerButton,
  gifPickerEnabled,
  remoteGifSearchEnabled,
  gifSearchUrl,
  gifSearchAuthMode,
  gifSearchMatrixAuth = false,
  customGifResults,
  isUploadingAttachment,
  canSend,
  isSending,
  canEditPreviousMessage,
  onValueChange,
  onSubmit,
  onEditPreviousMessage,
  onAttachmentInputChange,
  onPasteFiles,
  onApplyAutocompleteOption,
  onSelectNextSlashCommandParameter,
  onToggleGifPicker,
  onToggleEmojiPicker,
  onSelectEmoji,
  onSelectGif,
  onSelectCompactGif,
}: ComposerInputSurfaceProps) {
  const { t } = useTranslation();
  const editorEmoticons = useMemo(() => new Map(Array.from(roomEmoticonMap, ([name, url]) =>
    [name, scopedEmoticonUrl(clientId, url) ?? ""])), [clientId, roomEmoticonMap]);
  const gifPreviews = useMemo(() => customGifResults.map((gif) => ({
    ...gif, previewUrl: scopedEmoticonUrl(clientId, gif.previewUrl) ?? "",
  })), [clientId, customGifResults]);
  const emojiPickerId = useId();
  const gifPickerId = useId();
  const uploadLabel = t("timeline.composer.actions.uploadAttachment", { defaultValue: "Upload file or image" });
  const { surfaceRef, onKeyDown, onKeyDownCapture } = useComposerAutocompleteKeyboard(
    isAutocompleteOpen,
    isAutocompletePending,
    autocompleteStateKind,
    autocompleteOptions,
    compactGifPickerOpen,
    onApplyAutocompleteOption,
    onSelectNextSlashCommandParameter,
    onSubmit,
    canEditPreviousMessage,
    onEditPreviousMessage,
  );
  const restoreFocus = useRef(false);
  const attachEditor = useCallback((editor: ComposerEditorHandle | null) => {
    editorRef.current = editor;
    if (!editor) {
      // The old editor is still in the document when React detaches its handle.
      restoreFocus.current = getComposerKeyboardContext(surfaceRef.current, document.activeElement)?.isEditorTarget ?? false;
    }
  }, [editorRef, surfaceRef]);
  const hasCommandInputs = Boolean(slashCommandDraft);
  const isCommandChromeMode =
    slashCommandDraft?.command.behavior === "execute"
    && slashCommandDraft.command.id !== "me";
  let slashInputPaddingClass = "!pl-12 !pr-[7.5rem] before:!left-12 before:!right-[7.5rem]";
  if (isCommandChromeMode) {
    slashInputPaddingClass = primaryAction
      ? "!pl-3 !pr-[6.25rem] before:!left-3 before:!right-[6.25rem]"
      : "!pl-3 !pr-12 before:!left-3 before:!right-12";
  }
  useLayoutEffect(() => {
    if (restoreFocus.current) editorRef.current?.focus({ preventScroll: true });
    restoreFocus.current = false;
  }, [editorRef, hasCommandInputs]);

  return (
    <div
      ref={surfaceRef}
      className="flex items-stretch"
      onKeyDown={onKeyDown}
      onKeyDownCapture={onKeyDownCapture}
    >
      <div className="relative min-w-0 flex-1">
        {!isCommandChromeMode && (
          <ComposerAttachmentPicker key={attachmentTargetKey} label={attachmentOptions?.label ?? uploadLabel} inputRef={attachmentInputRef}
            multiple={attachmentOptions?.multiple ?? true} accept={attachmentOptions?.accept}
            className="absolute top-2.5 left-2 z-10" disabled={readOnly || isUploadingAttachment || attachmentOptions?.disabled} busy={isUploadingAttachment}
            onChange={onAttachmentInputChange} onFiles={onPasteFiles} />
        )}
        {slashCommandDraft ? (
          <ComposerSlashCommandInput
            ref={attachEditor}
            value={text}
            cursorPosition={cursorPosition}
            draft={slashCommandDraft}
            parameterMetadata={slashCommandParameterMetadata}
            className={slashInputPaddingClass}
            onValueChange={onValueChange}
            onSubmit={onSubmit}
            onShiftSubmit={onShiftSlashSubmit}
            onBeforeCancel={onBeforeSlashCancel}
            onPasteFiles={onPasteFiles}
            onCancel={() => {
              onValueChange("", 0);
              requestAnimationFrame(() => editorRef.current?.focus());
            }}
          />
        ) : (
          <LexicalComposerEditor
            readOnly={readOnly}
            placeholder={placeholder}
            urlCleanupPolicy={urlCleanupPolicy}
            ref={attachEditor}
            value={text}
            cursorPosition={cursorPosition}
            maxLength={2000}
            roomEmoticonMap={editorEmoticons}
            mentionLabelMap={mentionLabelMap}
            isEmpty={text.length === 0}
            isSingleLine={isSingleLine}
            className="!pl-12 !pr-[7.5rem] before:!left-12 before:!right-[7.5rem]"
            onValueChange={onValueChange}
            onSubmit={onSubmit}
            onPasteFiles={onPasteFiles}
          />
        )}
        {isAutocompleteOpen && (
          <ComposerAutocompleteList
            options={autocompleteOptions}
            clientId={clientId}
            emoticonMap={editorEmoticons}
            onApply={onApplyAutocompleteOption}
          />
        )}
        {!isAutocompleteOpen && slashCommandOverlay}
        {compactGifPickerOpen && compactGifCommandQuery !== null && (
          <div className="absolute bottom-full left-0 z-30 mb-2 w-full">
            <CompactGifPicker
              enabled={remoteGifSearchEnabled}
              remoteSearchEnabled={remoteGifSearchEnabled}
              authMode={gifSearchAuthMode}
              useMatrixAuth={gifSearchMatrixAuth}
              customSearchUrl={gifSearchUrl}
              customResults={[]}
              query={compactGifCommandQuery}
              onSelect={onSelectCompactGif}
            />
          </div>
        )}
        <ComposerActionButtons
          readOnly={readOnly}
          gifSendDisabled={gifSendDisabled}
          sendLabel={sendLabel}
          hideMediaPickers={isCommandChromeMode}
          primaryAction={primaryAction}
          emojiPickerOpen={emojiPickerOpen}
          gifPickerOpen={gifPickerOpen}
          emojiPickerId={emojiPickerId}
          gifPickerId={gifPickerId}
          isAutocompleteEmoji={isAutocompleteOpen && autocompleteStateKind === "emoji"}
          canSend={canSend}
          isSending={isSending}
          showGifPickerButton={showGifPickerButton}
          emojiPickerButtonRef={emojiPickerButtonRef}
          gifPickerButtonRef={gifPickerButtonRef}
          onToggleGifPicker={onToggleGifPicker}
          onToggleEmojiPicker={onToggleEmojiPicker}
          onSend={onSubmit}
        />

        {!isCommandChromeMode && emojiPickerOpen && (
          <div id={emojiPickerId} ref={emojiPickerRef} className="absolute right-0 bottom-full z-30 mb-2">
            <ChatEmojiPicker clientId={clientId} entries={effectiveEmojiEntries} onSelect={onSelectEmoji} />
          </div>
        )}
        {!isCommandChromeMode && showGifPickerButton && gifPickerOpen && (
          <div id={gifPickerId} ref={gifPickerRef} className="absolute right-0 bottom-full z-30 mb-2">
            <GifPicker
              enabled={gifPickerEnabled}
              remoteSearchEnabled={remoteGifSearchEnabled}
              authMode={gifSearchAuthMode}
              useMatrixAuth={gifSearchMatrixAuth}
              customSearchUrl={gifSearchUrl}
              customResults={gifPreviews}
              onSelect={onSelectGif}
            />
          </div>
        )}
        {showCounter && (
          <span className={getComposerCounterClass(showGifPickerButton, charsLeft)}>
            {charsLeft}
          </span>
        )}
      </div>
    </div>
  );
}
