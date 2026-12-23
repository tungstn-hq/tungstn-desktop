export function colorForSpaceEntityId(id: string): string {
  let hash = 0;
  for (let index = 0; index < id.length; index += 1) {
    hash = ((hash * 31) + id.charCodeAt(index)) >>> 0;
  }
  const palette = [
    "#6366f1",
    "#8b5cf6",
    "#ec4899",
    "#f97316",
    "#22c55e",
    "#14b8a6",
    "#3b82f6",
  ];
  return palette[hash % palette.length] ?? palette[0]!;
}
