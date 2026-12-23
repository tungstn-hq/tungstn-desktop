const AVATAR_COLORS = [
  "#6366f1",
  "#8b5cf6",
  "#ec4899",
  "#f43f5e",
  "#f97316",
  "#22c55e",
  "#14b8a6",
  "#3b82f6",
] as const;

export function localPart(mxid: string): string {
  return mxid.match(/^@?([^@:]+)/)?.[1] ?? mxid;
}

export function colorFor(value: string): string {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = ((hash * 31) + value.charCodeAt(index)) >>> 0;
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length] ?? AVATAR_COLORS[0];
}

export function userIdFromClientId(clientId: string): string | null {
  const separatorIndex = clientId.lastIndexOf("@");
  if (separatorIndex <= 0 || separatorIndex === clientId.length - 1) return null;
  return `@${clientId.slice(0, separatorIndex)}:${clientId.slice(separatorIndex + 1)}`;
}
