// Invalidates asynchronous projections even for A -> B -> A account switches.
let generation = 0;
const listeners = new Set<() => void>();

export function subscribeWorkspaceGeneration(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function workspaceGeneration(): number {
  return generation;
}

export function invalidateWorkspace(): void {
  generation += 1;
  for (const listener of listeners) listener();
}
