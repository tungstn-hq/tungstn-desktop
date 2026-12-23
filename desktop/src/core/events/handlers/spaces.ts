import type { AppEvent, SpaceSummary } from "@/core/types";

interface SpacesEventDeps {
  fetchSpaces: (clientId?: string | null) => void;
  upsertSpace: (space: SpaceSummary) => void;
  removeSpace: (
    clientId: string,
    spaceId: string,
    options?: { preserveActive?: boolean },
  ) => void;
  hydrateNotifications: (clientId?: string | null) => void;
  invalidateRoomPermissions?: (clientId: string, roomId: string) => void;
}

export function handleSpacesEvent(event: AppEvent, deps: SpacesEventDeps): boolean {
  switch (event.domain) {
    case "SpaceAdded":
    case "SpaceRemoved":
    case "SpaceChildrenChanged":
      deps.invalidateRoomPermissions?.(event.payload.client_id, event.payload.space_id);
      deps.fetchSpaces(event.payload.client_id);
      deps.hydrateNotifications(event.payload.client_id);
      return true;

    case "SpaceListEntryUpdated":
      deps.invalidateRoomPermissions?.(event.payload.space.client_id, event.payload.space.space_id);
      deps.upsertSpace(event.payload.space);
      deps.hydrateNotifications(event.payload.space.client_id);
      return true;

    case "SpaceListEntryRemoved":
      deps.invalidateRoomPermissions?.(event.payload.client_id, event.payload.space_id);
      // Space-list diffs share the same transient remove/re-add behavior as rooms.
      deps.removeSpace(event.payload.client_id, event.payload.space_id, { preserveActive: true });
      deps.hydrateNotifications(event.payload.client_id);
      return true;

    default:
      return false;
  }
}
