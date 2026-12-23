import type { TFunction } from "i18next";

export const paletteKeys = {
  previous: "ArrowUp",
  next: "ArrowDown",
  pageUp: "PageUp",
  pageDown: "PageDown",
  first: "Home",
  last: "End",
  open: "Enter",
} as const;

export function paletteShortcutGroups(t: TFunction) {
  return [
    { target: "palette" as const, label: t("shortcuts.context.palette", { defaultValue: "Command palette" }), rows: [
      { label: t("shortcuts.palette.previous", { defaultValue: "Previous result" }), chords: [paletteKeys.previous] },
      { label: t("shortcuts.palette.next", { defaultValue: "Next result" }), chords: [paletteKeys.next] },
      { label: t("shortcuts.palette.pageUp", { defaultValue: "Move up one page" }), chords: [paletteKeys.pageUp] },
      { label: t("shortcuts.palette.pageDown", { defaultValue: "Move down one page" }), chords: [paletteKeys.pageDown] },
      { label: t("shortcuts.palette.first", { defaultValue: "First result" }), chords: [paletteKeys.first] },
      { label: t("shortcuts.palette.last", { defaultValue: "Last result" }), chords: [paletteKeys.last] },
      { label: t("shortcuts.palette.open", { defaultValue: "Open the selected result" }), chords: [paletteKeys.open] },
    ] },
  ];
}
