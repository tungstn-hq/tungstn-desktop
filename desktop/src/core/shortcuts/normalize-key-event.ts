const SPECIAL_KEYS: Record<string, string> = {
  " ": "Space",
  ArrowDown: "ArrowDown",
  ArrowLeft: "ArrowLeft",
  ArrowRight: "ArrowRight",
  ArrowUp: "ArrowUp",
  Backspace: "Backspace",
  Delete: "Delete",
  End: "End",
  Enter: "Enter",
  Escape: "Escape",
  Home: "Home",
  PageDown: "PageDown",
  PageUp: "PageUp",
  Tab: "Tab",
};

type BrowserModifierKey = "Alt" | "Control" | "Meta" | "Shift";

const MODIFIER_KEY_NAMES: Record<string, BrowserModifierKey> = {
  Alt: "Alt",
  AltLeft: "Alt",
  AltRight: "Alt",
  Control: "Control",
  ControlLeft: "Control",
  ControlRight: "Control",
  Meta: "Meta",
  MetaLeft: "Meta",
  MetaRight: "Meta",
  Shift: "Shift",
  ShiftLeft: "Shift",
  ShiftRight: "Shift",
};

export function isMacShortcutPlatform(platform = globalThis.navigator?.platform ?? ""): boolean {
  return /Mac|iPhone|iPad|iPod/.test(platform);
}

function normalizeKey(key: string): string {
  const special = SPECIAL_KEYS[key];
  if (special) return special;
  if (/^F\d{1,2}$/.test(key)) return key;
  if (key.length === 1) return key.toUpperCase();
  return key;
}

function normalizePhysicalKey(event: KeyboardEvent): string {
  const { code } = event;
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^Numpad\d$/.test(code)) return code.slice(6);
  if (/^F\d{1,2}$/.test(code)) return code;

  switch (code) {
    case "Backquote":
      return "`";
    case "Backslash":
      return "\\";
    case "BracketLeft":
      return "[";
    case "BracketRight":
      return "]";
    case "Comma":
      return ",";
    case "Equal":
      return "=";
    case "Minus":
      return "-";
    case "Period":
      return ".";
    case "Quote":
      return "'";
    case "Semicolon":
      return ";";
    case "Slash":
      return "/";
    default:
      return normalizeKey(event.key);
  }
}

function modifierParts(event: KeyboardEvent | MouseEvent): string[] {
  const parts: string[] = [];
  const usesMetaAsMod = isMacShortcutPlatform();

  if (usesMetaAsMod) {
    if (event.metaKey) parts.push("Mod");
    if (event.ctrlKey) parts.push("Control");
  } else if (event.ctrlKey) {
    parts.push("Mod");
  }
  if (!usesMetaAsMod && event.metaKey) parts.push("Super");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  return parts;
}

function browserModifierKey(event: KeyboardEvent): BrowserModifierKey | null {
  return MODIFIER_KEY_NAMES[event.key] ?? MODIFIER_KEY_NAMES[event.code] ?? null;
}

function normalizeModifierKey(event: KeyboardEvent): string | null {
  const modifier = browserModifierKey(event);
  if (!modifier) return null;

  switch (modifier) {
    case "Control":
      return isMacShortcutPlatform() ? "Control" : "Mod";
    case "Meta":
      return isMacShortcutPlatform() ? "Mod" : "Super";
    default:
      return modifier;
  }
}

export function isModifierKeyEvent(event: KeyboardEvent): boolean {
  return browserModifierKey(event) !== null;
}

function normalizeMouseButton(button: number): string | null {
  switch (button) {
    case 0:
      return "MouseLeft";
    case 1:
      return "MouseMiddle";
    case 2:
      return "MouseRight";
    case 3:
      return "MouseBack";
    case 4:
      return "MouseForward";
    default:
      return Number.isInteger(button) && button >= 0
        ? `MouseButton${button}`
        : null;
  }
}

export function normalizeKeyEvent(event: KeyboardEvent): string | null {
  if (event.isComposing || event.keyCode === 229) return null;

  const parts = modifierParts(event);

  const modifierKey = normalizeModifierKey(event);
  if (modifierKey) {
    return [...parts.filter((part) => part !== modifierKey), modifierKey].join(
      "+",
    );
  }

  const key = normalizePhysicalKey(event);
  parts.push(key);

  return parts.join("+");
}

export function normalizeMouseEvent(event: MouseEvent): string | null {
  const button = normalizeMouseButton(event.button);
  if (!button) return null;

  return [...modifierParts(event), button].join("+");
}
