export interface ReadingPosition {
  version: 1;
  eventId: string;
  viewportOffset: number;
  mode: "latest" | "history";
  latestTimestamp: number;
}

function key(clientId: string, roomId: string, threadRootId?: string): string {
  return `tungstn-position:${JSON.stringify(threadRootId ? [clientId, roomId, threadRootId] : [clientId, roomId])}`;
}

export function readPosition(clientId: string, roomId: string, threadRootId?: string): ReadingPosition | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key(clientId, roomId, threadRootId)) ?? "null");
    if (!value || typeof value !== "object") return null;
    const position = value as Partial<ReadingPosition>;
    return position.version === 1 && typeof position.eventId === "string" && position.eventId.startsWith("$")
      && Number.isFinite(position.viewportOffset) && Number.isFinite(position.latestTimestamp)
      && (position.mode === "latest" || position.mode === "history") ? position as ReadingPosition : null;
  } catch { return null; }
}

export function savePosition(clientId: string, roomId: string, position: ReadingPosition, threadRootId?: string): void {
  try { localStorage.setItem(key(clientId, roomId, threadRootId), JSON.stringify(position)); } catch { /* A position must never block navigation. */ }
}
