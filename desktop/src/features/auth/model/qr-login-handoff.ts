// Ephemeral ownership only. Native retains results until explicit review acknowledgement.
const liveAttempts = new Set<string>();
const listeners = new Set<() => void>();

export function ownsLiveQrLogin(id: string): boolean { return liveAttempts.has(id); }

export function claimLiveQrLogin(id: string): void { liveAttempts.add(id); }

export function handoffQrLogin(id?: string): void {
  if (id) liveAttempts.delete(id);
  for (const listener of listeners) listener();
}

export function onQrLoginHandoff(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
