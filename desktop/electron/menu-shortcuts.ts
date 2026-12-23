import type { Menu } from "electron";
import type { DesktopShortcut } from "./preload-api";

export function menuShortcuts(menu: Menu | null, platform: string): DesktopShortcut[] {
  return (menu?.items ?? []).flatMap(item => {
    if (!item.visible || !item.enabled || item.role?.toLowerCase() === "editmenu") return [];
    if (item.submenu) return menuShortcuts(item.submenu, platform);
    if (item.registerAccelerator === false) return [];
    const keys = (platform === "darwin" && item.userAccelerator) || item.accelerator;
    return keys ? [{ label: item.label.replace(/&(?!&)/g, ""), keys }] : [];
  });
}

export const devToolsKey = "F12";
export const devToolsLetter = "I";
export function windowShortcuts(menu: Menu | null, isDev: boolean): DesktopShortcut[] {
  const shortcuts = menuShortcuts(menu, process.platform);
  if (isDev) {
    for (const keys of [devToolsKey, `Ctrl+Shift+${devToolsLetter}`]) {
      if (!shortcuts.some(row => row.keys === keys)) shortcuts.push({ label: "Toggle Developer Tools", keys });
    }
  }
  return shortcuts;
}
