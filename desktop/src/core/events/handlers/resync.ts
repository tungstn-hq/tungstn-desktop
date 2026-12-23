import type { AppEvent } from "@/core/types";

type MaybePromise = unknown | Promise<unknown>;

interface ResyncEventDeps {
  activeClientId: string | null;
  fetchRooms: (clientId: string) => MaybePromise;
  fetchSpaces: (clientId: string) => MaybePromise;
  hydrateNotifications: (clientId: string) => MaybePromise;
  loadClientSyncStatus: (clientId: string) => MaybePromise;
  refreshMyProfile: () => MaybePromise;
  resyncOpenTimelines: (clientId: string) => MaybePromise;
}

export function handleResyncEvent(event: AppEvent, deps: ResyncEventDeps): boolean {
  if (event.domain !== "ResyncNeeded") return false;
  if (!deps.activeClientId) return true;

  void deps.fetchRooms(deps.activeClientId);
  void deps.fetchSpaces(deps.activeClientId);
  void deps.hydrateNotifications(deps.activeClientId);
  void deps.loadClientSyncStatus(deps.activeClientId);
  void deps.refreshMyProfile();
  void deps.resyncOpenTimelines(deps.activeClientId);
  return true;
}
