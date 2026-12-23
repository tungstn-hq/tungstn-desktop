export type SpaceNavigationPath = readonly string[];

export function spacePathKey(path: SpaceNavigationPath): string {
  return JSON.stringify(path);
}

export function appendSpacePath(
  path: SpaceNavigationPath,
  roomId: string,
): SpaceNavigationPath {
  return [...path, roomId];
}

export function pathContainsRoom(
  path: SpaceNavigationPath,
  roomId: string,
): boolean {
  return path.includes(roomId);
}

export function parentSpacePath(
  path: SpaceNavigationPath,
): SpaceNavigationPath | null {
  return path.length > 1 ? path.slice(0, -1) : null;
}
