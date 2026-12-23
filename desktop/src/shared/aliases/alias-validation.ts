export type RoomAliasValidationError = "empty" | "invalid" | "duplicate" | null;

export interface RoomAddressEntry {
  alias: string;
  isCanonical: boolean;
  isLocal: boolean;
}

export function validateRoomAlias(
  raw: string,
  existingAliases?: ReadonlySet<string>,
): RoomAliasValidationError {
  const trimmed = raw.trim();
  if (!trimmed) return "empty";
  if (!trimmed.startsWith("#") || /\s/.test(trimmed)) return "invalid";

  const colonIndex = trimmed.indexOf(":");
  if (colonIndex <= 1) return "invalid";

  const localpart = trimmed.slice(1, colonIndex);
  const server = trimmed.slice(colonIndex + 1);
  if (!localpart || !server) return "invalid";
  if (
    server.startsWith(":")
    || server.endsWith(":")
    || /^[.#/]/.test(server)
    || /[#/.]$/.test(server)
    || /[#/\s]/.test(server)
  ) {
    return "invalid";
  }

  if (existingAliases?.has(trimmed)) return "duplicate";
  return null;
}

export function buildRoomAddresses(
  canonicalAlias: string | null,
  altAliases: string[],
): RoomAddressEntry[] {
  const localSet = new Set(altAliases);
  const entries: RoomAddressEntry[] = [];
  const seen = new Set<string>();

  if (canonicalAlias) {
    seen.add(canonicalAlias);
    entries.push({
      alias: canonicalAlias,
      isCanonical: true,
      isLocal: localSet.has(canonicalAlias),
    });
  }

  for (const alias of altAliases) {
    if (!alias || seen.has(alias)) continue;
    seen.add(alias);
    entries.push({
      alias,
      isCanonical: false,
      isLocal: true,
    });
  }

  return entries;
}
