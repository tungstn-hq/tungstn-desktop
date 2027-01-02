import type {
  AppEvent,
  RailUnreadCounts,
  SpaceNotificationSummary,
  SpaceSummary,
} from "@/core/types";
import type { SpaceNotificationUpdateProgressPayload } from "@/stores/notification-store";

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
  invalidateSpaceEmoticons?: (clientId: string, spaceId: string) => void;
  applySpaceRailNotifications?: (
    clientId: string,
    generation: number,
    badgeRevision: number,
    spaceNotifications: Readonly<Partial<Record<string, SpaceNotificationSummary>>> | undefined,
    spaceUnread?: Readonly<Partial<Record<string, RailUnreadCounts>>>,
    railSpaceIds?: ReadonlySet<string>,
  ) => void;
  applySpaceNotificationUpdateProgress?: (
    payload: SpaceNotificationUpdateProgressPayload,
  ) => void;
}

export function handleSpacesEvent(event: AppEvent, deps: SpacesEventDeps): boolean {
  switch (event.domain) {
    case "SpaceAdded":
    case "SpaceRemoved":
    case "SpaceChildrenChanged":
      deps.invalidateRoomPermissions?.(event.payload.client_id, event.payload.space_id);
      deps.invalidateSpaceEmoticons?.(event.payload.client_id, event.payload.space_id);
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

    case "SpaceRailUpdated": {
      const railSpaceIds = new Set<string>();
      for (const group of event.payload.groups) {
        railSpaceIds.add(group.parent.space_id);
        for (const child of group.children) {
          railSpaceIds.add(child.space_id);
        }
      }
      deps.applySpaceRailNotifications?.(
        event.payload.client_id,
        event.payload.generation,
        event.payload.badge_snapshot.revision,
        event.payload.badge_snapshot.badges.space_notifications,
        event.payload.badge_snapshot.badges.spaces,
        railSpaceIds,
      );
      return true;
    }

    case "SpaceRailBadgesUpdated":
      deps.applySpaceRailNotifications?.(
        event.payload.client_id,
        event.payload.generation,
        event.payload.revision,
        event.payload.badges.space_notifications,
        event.payload.badges.spaces,
      );
      return true;

    case "SpaceNotificationUpdateProgress":
      deps.applySpaceNotificationUpdateProgress?.(event.payload);
      return true;

    default:
      return false;
  }
}
