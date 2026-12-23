import { isMacShortcutPlatform } from "@/core/shortcuts/normalize-key-event";

export const sidebarShortcutKey = "b";

export function sidebarChords(platform: string): string[] {
  const key = sidebarShortcutKey.toUpperCase();
  return [`Mod+${key}`, `${isMacShortcutPlatform(platform) ? "Control" : "Super"}+${key}`];
}
