/** Parse an account- and room-scoped preview produced by the authenticated emoji cache. */
export function parseCachedEmojiUrl(source: string) {
  if (!source.startsWith("tungstn-media-playback://emoji")) return null;
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    return null;
  }
  if (url.host !== "emoji" || url.username || url.password || (url.pathname && url.pathname !== "/") || url.hash) return null;
  const clientId = url.searchParams.get("clientId");
  const roomId = url.searchParams.get("roomId");
  const sha256 = url.searchParams.get("sha256");
  if (!clientId || !roomId || !sha256 || !/^base64:[A-Za-z0-9+/]{43}=$/.test(sha256)) return null;
  return { clientId, roomId, sha256 };
}
