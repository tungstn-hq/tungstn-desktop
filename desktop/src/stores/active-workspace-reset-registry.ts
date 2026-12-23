type ActiveWorkspaceResetter = () => void;

const resetters = new Map<string, ActiveWorkspaceResetter>();

export function registerActiveWorkspaceResetter(
  key: string,
  resetter: ActiveWorkspaceResetter,
): void {
  resetters.set(key, resetter);
}

export function resetRegisteredActiveWorkspaceState(): void {
  for (const resetter of resetters.values()) {
    try {
      resetter();
    } catch {
      // Continue resetting the remaining independently owned stores.
    }
  }
}
