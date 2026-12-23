import type { TFunction } from "i18next";

export const composerKeys = {
  send: "Enter",
  lineBreak: "Shift+Enter",
  editPrevious: "ArrowUp",
} as const;

export const autocompleteKeys = {
  previous: "ArrowUp",
  next: "ArrowDown",
  accept: ["Tab", "Enter"],
  dismiss: "Escape",
} as const;

export const slashKeys = {
  advance: "Tab",
  submit: "Enter",
  cancel: "Escape",
  remove: "Backspace",
} as const;

export const emojiKeys = {
  move: ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"],
  choose: "Enter",
  dismiss: "Escape",
} as const;

export const gifKeys = {
  choose: "Tab",
  dismiss: "Escape",
} as const;

export const editKeys = {
  save: "Enter",
  cancel: "Escape",
} as const;

export const roomPanelsKeys = {
  close: "Escape",
} as const;

export const reactionKeys = {
  details: "ArrowDown",
  focusPreview: "Tab",
  closePreview: "Escape",
} as const;

export function timelineShortcutGroups(t: TFunction) {
  return [
    { target: "composer" as const, label: t("shortcuts.context.composer", { defaultValue: "Message composer" }), rows: [
      { label: t("shortcuts.composer.send", { defaultValue: "Send message" }), chords: [composerKeys.send] },
      { label: t("shortcuts.composer.lineBreak", { defaultValue: "Start a new line" }), chords: [composerKeys.lineBreak] },
      { label: t("shortcuts.composer.editPrevious", { defaultValue: "Edit your last message from an empty composer" }), chords: [composerKeys.editPrevious] },
    ] },
    { target: "composer" as const, label: t("shortcuts.context.autocomplete", { defaultValue: "Composer suggestions" }), rows: [
      { label: t("shortcuts.autocomplete.previous", { defaultValue: "Previous suggestion" }), chords: [autocompleteKeys.previous] },
      { label: t("shortcuts.autocomplete.next", { defaultValue: "Next suggestion" }), chords: [autocompleteKeys.next] },
      { label: t("shortcuts.autocomplete.accept", { defaultValue: "Choose the selected suggestion" }), chords: autocompleteKeys.accept },
      { label: t("shortcuts.autocomplete.dismiss", { defaultValue: "Dismiss suggestions" }), chords: [autocompleteKeys.dismiss] },
    ] },
    { target: "composer" as const, label: t("shortcuts.context.slash", { defaultValue: "Slash command" }), rows: [
      { label: t("shortcuts.slash.advance", { defaultValue: "Advance to the next field or submit the command" }), chords: [slashKeys.advance] },
      { label: t("shortcuts.slash.submit", { defaultValue: "Run command" }), chords: [slashKeys.submit] },
      { label: t("shortcuts.slash.cancel", { defaultValue: "Clear a field or cancel the command" }), chords: [slashKeys.cancel] },
      { label: t("shortcuts.slash.remove", { defaultValue: "Cancel from an empty final field" }), chords: [slashKeys.remove] },
    ] },
    { target: "room" as const, label: t("shortcuts.context.emoji", { defaultValue: "Emoji picker" }), rows: [
      { label: t("shortcuts.emoji.move", { defaultValue: "Move through emoji" }), chords: emojiKeys.move },
      { label: t("shortcuts.emoji.choose", { defaultValue: "Choose the selected emoji" }), chords: [emojiKeys.choose] },
      { label: t("shortcuts.emoji.dismiss", { defaultValue: "Close the picker" }), chords: [emojiKeys.dismiss] },
    ] },
    { target: "composer" as const, label: t("shortcuts.context.gif", { defaultValue: "GIF picker" }), rows: [
      { label: t("shortcuts.gif.choose", { defaultValue: "Send the selected result in the compact picker" }), chords: [gifKeys.choose] },
      { label: t("shortcuts.gif.dismiss", { defaultValue: "Close the picker" }), chords: [gifKeys.dismiss] },
    ] },
    { target: "composer" as const, label: t("shortcuts.context.edit", { defaultValue: "Editing a message" }), rows: [
      { label: t("shortcuts.edit.save", { defaultValue: "Save the edit" }), chords: [editKeys.save] },
      { label: t("shortcuts.edit.cancel", { defaultValue: "Cancel the edit" }), chords: [editKeys.cancel] },
    ] },
    { target: "room" as const, label: t("shortcuts.context.roomPanels", { defaultValue: "Room panels" }), rows: [
      { label: t("shortcuts.roomPanels.close", { defaultValue: "Close Pins, the thread list or the thread reader" }), chords: [roomPanelsKeys.close] },
    ] },
    { target: "room" as const, label: t("shortcuts.context.reaction", { defaultValue: "Message reactions" }), rows: [
      { label: t("shortcuts.reaction.details", { defaultValue: "Open reaction details" }), chords: [reactionKeys.details] },
      { label: t("shortcuts.reaction.focusPreview", { defaultValue: "Focus the action in the reaction preview" }), chords: [reactionKeys.focusPreview] },
      { label: t("shortcuts.reaction.closePreview", { defaultValue: "Close the reaction preview or picker" }), chords: [reactionKeys.closePreview] },
    ] },
  ];
}
