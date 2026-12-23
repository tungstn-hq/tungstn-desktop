import type { TFunction } from "i18next";

export const panelKeys = {
  resize: ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"],
  min: "Home",
  max: "End",
} as const;

export function panelShortcutGroups(t: TFunction) {
  return [
    { target: "window" as const, label: t("shortcuts.context.panel", { defaultValue: "Panel resize handle" }), rows: [
      { label: t("shortcuts.panel.resize", { defaultValue: "Resize the panel along its edge" }), chords: panelKeys.resize },
      { label: t("shortcuts.panel.min", { defaultValue: "Smallest panel size" }), chords: [panelKeys.min] },
      { label: t("shortcuts.panel.max", { defaultValue: "Largest panel size" }), chords: [panelKeys.max] },
    ] },
  ];
}
