import type { TFunction } from "i18next";

export const treeKeys = {
  previous: "ArrowUp",
  next: "ArrowDown",
  collapse: "ArrowLeft",
  expand: "ArrowRight",
  open: "Enter",
} as const;

export function spaceTreeShortcutGroups(t: TFunction) {
  return [
    { target: "window" as const, label: t("shortcuts.context.tree", { defaultValue: "Space contents" }), rows: [
      { label: t("shortcuts.tree.previous", { defaultValue: "Previous row" }), chords: [treeKeys.previous] },
      { label: t("shortcuts.tree.next", { defaultValue: "Next row" }), chords: [treeKeys.next] },
      { label: t("shortcuts.tree.collapse", { defaultValue: "Collapse the space or move to its parent" }), chords: [treeKeys.collapse] },
      { label: t("shortcuts.tree.expand", { defaultValue: "Expand the space or move to its first child" }), chords: [treeKeys.expand] },
      { label: t("shortcuts.tree.open", { defaultValue: "Open the selected room, space or preview" }), chords: [treeKeys.open] },
    ] },
  ];
}
