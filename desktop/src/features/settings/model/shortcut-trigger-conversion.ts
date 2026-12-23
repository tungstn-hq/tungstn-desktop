import { normalizeSystemShortcutTrigger } from "./system-shortcut-settings";
import { nativeTriggerParts, xdgShortcutKeyName } from "./shortcut-triggers";

export interface ShortcutFlashBinding {
  rowKey: string;
  commandId?: string;
  keyboardShortcut?: string | null;
  systemTrigger?: string | null;
}

interface SystemShortcutDisplayTriggerOptions {
  preferredTrigger: string | null;
  statusTriggerDescription: string | null | undefined;
  usesDesktopDialogForRow: boolean;
  usesSystemShortcutApprovalRequest: boolean;
  systemShortcutPendingApply: boolean;
}

export function systemShortcutDisplayTrigger({
  preferredTrigger,
  statusTriggerDescription,
  usesDesktopDialogForRow,
  usesSystemShortcutApprovalRequest,
  systemShortcutPendingApply,
}: SystemShortcutDisplayTriggerOptions): string | null {
  if (usesDesktopDialogForRow) return statusTriggerDescription ?? null;
  if (usesSystemShortcutApprovalRequest && systemShortcutPendingApply) {
    return preferredTrigger;
  }
  return statusTriggerDescription ?? preferredTrigger;
}

export function shortcutFlashRowsForShortcut(
  shortcut: string,
  bindings: readonly ShortcutFlashBinding[],
  platform: string,
): string[] {
  const normalizedKeyboardShortcut = normalizeKeyboardShortcutForMatch(shortcut);
  const normalizedSystemTrigger = normalizeSystemShortcutTrigger(
    portalTriggerFromFocusedShortcutForPlatform(shortcut, platform),
  );
  const matchedRows = new Set<string>();

  for (const binding of bindings) {
    if (
      normalizedKeyboardShortcut &&
      normalizeKeyboardShortcutForMatch(binding.keyboardShortcut) ===
        normalizedKeyboardShortcut
    ) {
      matchedRows.add(binding.rowKey);
      continue;
    }
    if (
      normalizedSystemTrigger &&
      normalizeSystemShortcutTrigger(binding.systemTrigger ?? null) ===
        normalizedSystemTrigger
    ) {
      matchedRows.add(binding.rowKey);
    }
  }

  return [...matchedRows];
}

export function shortcutFlashRowsForCommand(
  commandId: string,
  bindings: readonly ShortcutFlashBinding[],
): string[] {
  return [
    ...new Set(
      bindings
        .filter((binding) => binding.commandId === commandId)
        .map((binding) => binding.rowKey),
    ),
  ];
}

function normalizeKeyboardShortcutForMatch(
  shortcut: string | null | undefined,
): string | null {
  const parts = shortcut
    ?.split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  const key = parts?.at(-1);
  if (!parts || !key) return null;

  const modifiers = parts
    .slice(0, -1)
    .map((part) => normalizeKeyboardModifierForMatch(part));
  const modifierOrder = ["mod", "control", "super", "alt", "shift"];
  const orderedModifiers = [...new Set(modifiers)].sort((a, b) => {
    const aIndex = modifierOrder.indexOf(a);
    const bIndex = modifierOrder.indexOf(b);
    if (aIndex === -1 && bIndex === -1) return a.localeCompare(b);
    if (aIndex === -1) return 1;
    if (bIndex === -1) return -1;
    return aIndex - bIndex;
  });
  return [...orderedModifiers, key.toLowerCase()].join("+");
}

function normalizeKeyboardModifierForMatch(modifier: string): string {
  switch (modifier.toLowerCase()) {
    case "cmdorctrl":
    case "commandorcontrol":
    case "mod":
      return "mod";
    case "ctrl":
    case "control":
      return "control";
    case "cmd":
    case "command":
    case "meta":
    case "super":
      return "super";
    case "option":
    case "alt":
      return "alt";
    case "shift":
      return "shift";
    default:
      return modifier.toLowerCase();
  }
}

export function shortcutFromNativeTrigger(
  trigger: string,
  platform = navigator.platform,
): string {
  return shortcutFromNativeTriggerForPlatform(trigger, platform);
}

export function portalTriggerFromFocusedShortcut(
  shortcut: string,
  platform = navigator.platform,
): string | null {
  return portalTriggerFromFocusedShortcutForPlatform(shortcut, platform);
}

export function portalTriggerFromFocusedShortcutForPlatform(
  shortcut: string,
  platform: string,
): string | null {
  const parts = shortcut
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  const key = parts.at(-1);
  if (!key) return null;

  const isMac = /Mac|iPhone|iPad|iPod/.test(platform);
  const modifiers = parts.slice(0, -1).map((part) => {
    switch (part.toLowerCase()) {
      case "mod":
        return isMac ? "LOGO" : "CTRL";
      case "control":
      case "ctrl":
        return "CTRL";
      case "super":
      case "meta":
      case "command":
        return "LOGO";
      case "shift":
        return "SHIFT";
      case "alt":
      case "option":
        return "ALT";
      default:
        return null;
    }
  });
  if (modifiers.some((modifier) => modifier === null)) return null;

  return [...modifiers, systemShortcutKeyName(key, isMac)].join("+");
}

function shortcutFromNativeTriggerForPlatform(
  trigger: string,
  platform: string,
): string {
  const isMac = /Mac|iPhone|iPad|iPod/.test(platform);
  const parts = nativeTriggerParts(trigger);
  if (parts.length === 0) return trigger;

  const key = parts.at(-1) ?? "";
  const modifiers = parts.slice(0, -1).flatMap((part) => {
    switch (part.toLowerCase()) {
      case "mod":
      case "commandorcontrol":
        return ["Mod"];
      case "control":
      case "ctrl":
      case "primary":
        return [isMac ? "Control" : "Mod"];
      case "command":
      case "logo":
      case "meta":
      case "super":
        return [isMac ? "Mod" : "Super"];
      case "shift":
        return ["Shift"];
      case "alt":
      case "option":
        return ["Alt"];
      default:
        return [];
    }
  });
  return [...new Set([...modifiers, shortcutKeyName(key, isMac)])].join("+");
}

function systemShortcutKeyName(key: string, isMac: boolean): string {
  switch (key.toLowerCase()) {
    case "mod":
      return isMac ? "Meta" : "Control";
    case "control":
    case "ctrl":
      return "Control";
    case "super":
    case "meta":
    case "command":
      return "Meta";
    case "alt":
    case "option":
      return "Alt";
    case "shift":
      return "Shift";
    default:
      return xdgShortcutKeyName(key);
  }
}

function shortcutKeyName(key: string, isMac: boolean): string {
  switch (key.toLowerCase()) {
    case "control":
    case "ctrl":
    case "primary":
      return isMac ? "Control" : "Mod";
    case "command":
    case "logo":
    case "meta":
    case "super":
      return isMac ? "Mod" : "Super";
    case "alt":
    case "option":
      return "Alt";
    case "shift":
      return "Shift";
    case "up":
      return "ArrowUp";
    case "down":
      return "ArrowDown";
    case "left":
      return "ArrowLeft";
    case "right":
      return "ArrowRight";
    case "space":
      return "Space";
    default:
      return key.length === 1 ? key.toUpperCase() : key;
  }
}
