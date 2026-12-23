export interface ComposerGifCommandState {
  query: string;
  start: number;
  end: number;
}

export function detectComposerGifCommandState(
  value: string,
  cursor: number,
): ComposerGifCommandState | null {
  if (cursor < 0 || cursor > value.length) return null;

  const lineStart = value.lastIndexOf("\n", Math.max(0, cursor - 1)) + 1;
  const nextLineBreak = value.indexOf("\n", cursor);
  const lineEnd = nextLineBreak < 0 ? value.length : nextLineBreak;

  if (value.slice(0, lineStart).trim().length > 0) return null;
  if (value.slice(lineEnd).trim().length > 0) return null;

  const line = value.slice(lineStart, lineEnd);
  const match = line.match(/^\/gif(?:\s+(.*)|\s*)$/i);
  if (!match) return null;

  return {
    query: (match[1] ?? "").trim(),
    start: lineStart,
    end: lineEnd,
  };
}
