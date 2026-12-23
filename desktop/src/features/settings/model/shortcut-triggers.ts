export function nativeTriggerParts(raw: string): string[] {
  const parts: string[] = [];
  let rest = raw.trim();
  while (rest.startsWith("<")) {
    const end = rest.indexOf(">");
    if (end === -1) break;
    const modifier = rest.slice(1, end).trim();
    if (modifier) parts.push(modifier);
    rest = rest.slice(end + 1).trim();
  }
  if (rest) {
    parts.push(
      ...rest
        .split("+")
        .map((part) => part.trim())
        .filter(Boolean),
    );
  }
  return parts;
}

export function xdgShortcutKeyName(key: string): string {
  switch (key) {
    case "ArrowUp":
      return "Up";
    case "ArrowDown":
      return "Down";
    case "ArrowLeft":
      return "Left";
    case "ArrowRight":
      return "Right";
    case "Enter":
      return "Return";
    case "Space":
      return "space";
    default:
      return key.length === 1 ? key.toLowerCase() : key;
  }
}
