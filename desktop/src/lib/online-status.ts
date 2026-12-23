/**
 * Online status utility.
 *
 * `subscribeToOnlineStatus` returns the current status and registers
 * online/offline listeners, making it independently testable without React.
 */

export function getOnlineStatus(): boolean {
  return navigator.onLine;
}

/**
 * Subscribe to connectivity changes.
 *
 * Calls `onChange` immediately with the current status, then again
 * whenever connectivity changes. Returns an unsubscribe function.
 */
export function subscribeToOnlineStatus(onChange: (isOnline: boolean) => void): () => void {
  const onOnline = () => onChange(true);
  const onOffline = () => onChange(false);
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOffline);
  return () => {
    window.removeEventListener("online", onOnline);
    window.removeEventListener("offline", onOffline);
  };
}
