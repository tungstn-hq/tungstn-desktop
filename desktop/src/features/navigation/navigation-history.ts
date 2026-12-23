import type { ReadingPosition } from "@/features/timeline";
import type { Destination } from "./model";

export interface VisitView {
  position?: ReadingPosition | null;
  directory?: "pins" | "threads";
  panelScroll?: number;
  pinEventId?: string;
  search?: { query: string; mode: "room" | "all" };
  searchEventId?: string;
  inboxRow?: string;
  timelineEventId?: string;
  threadRootId?: string;
  threadPosition?: ReadingPosition | null;
  linkHref?: string;
  linkOrdinal?: number;
}

export interface NavigationVisit extends VisitView {
  clientId: string;
  destination: Destination;
  /** The resolved Matrix event ID, even when the display event differs. */
  eventId?: string;
}

export type HistoryDirection = -1 | 1;

export function sameDestination(a: Destination, b: Destination): boolean {
  if (a.kind === "room" && b.kind === "room") return a.roomId === b.roomId &&
    a.context.spaceId === b.context.spaceId && a.context.otherRooms === b.context.otherRooms;
  if (a.kind === "space" && b.kind === "space") return a.spaceId === b.spaceId;
  if ((a.kind === "inbox" || a.kind === "messages") && (b.kind === "inbox" || b.kind === "messages")) {
    return true;
  }
  return a.kind === b.kind;
}

// The mounted view can read its actual viewport synchronously, before an account
// reset or a sidebar click unmounts it. History holds only the returned data.
let mounted: { clientId: string; roomId: string; capture: () => VisitView } | undefined;

export function registerVisitView(clientId: string, roomId: string, capture: () => VisitView) {
  const view = { clientId, roomId, capture };
  mounted = view;
  return () => { if (mounted === view) mounted = undefined; };
}

export function captureVisit(visit: NavigationVisit): NavigationVisit {
  if (visit.destination.kind !== "room" || mounted?.roomId !== visit.destination.roomId ||
    mounted.clientId !== visit.clientId) return visit;
  return { ...visit, ...mounted.capture() };
}
