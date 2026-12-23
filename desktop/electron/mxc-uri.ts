// Ruma's MXC grammar uses a Matrix server name and an opaque, non-empty media ID.
export function isMxcUrl(value: string | null | undefined): value is string {
  if (typeof value !== "string") return false;
  const match = /^mxc:\/\/((?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:.]+\])(?::([0-9]+))?)\/[-_a-zA-Z0-9]+$/.exec(value);
  const server = match?.[1];
  if (!server || server.length > 249 || (match?.[2] && Number(match[2]) > 65535)) return false;
  if (!server.startsWith("[")) return true;
  try {
    return Boolean(new URL(`https://${server}`).hostname);
  } catch {
    return false;
  }
}
