import { create } from "zustand";
import { resolveEventNavigation } from "@/core/bridge/rooms";
import { CoreCommandError } from "@/core/bridge/common";
import type { TimelineView } from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { useSpaceStore } from "@/stores/space-store";
import { useNavigationStore } from "./navigation-store";
import type { HistoryDirection, NavigationVisit, VisitView } from "./navigation-history";

export interface EventNavigationRequest {
  clientId: string;
  address: string;
  eventId: string | null;
  revision: number;
  origin: NavigationVisit;
  replay?: HistoryDirection;
  checkpoint?: { entries: NavigationVisit[]; cursor: number };
  focusBack?: boolean;
  startupFallback?: boolean;
  notificationId?: string;
  placementFinished?: boolean;
  status: "resolving" | "failed" | "choosing" | "ready";
  failure?: "keys" | "unavailable";
  result?: { view: TimelineView; eventId: string; displayEventId: string; via: string[] };
}

export const useEventNavigation = create<{
  request: EventNavigationRequest | null;
  returning: (NavigationVisit & { revision: number; searchUnavailable?: boolean }) | null;
}>(() => ({ request: null, returning: null }));

// This is only a click classifier. Rust parses and validates the complete address,
// including escaped identifiers and all via servers, before resolving any event.
export function isMatrixEventLink(address: string): boolean {
  try {
    const url = new URL(address);
    if (url.protocol === "matrix:") {
      const parts = url.pathname.split("/");
      const room = (part: string | undefined) => part === "roomid" || part === "room" || part === "r";
      const event = (part: string | undefined) => part === "event" || part === "e";
      return parts.length === 4 && Boolean(parts[1] && parts[3])
        && ((room(parts[0]) && event(parts[2])) || (event(parts[0]) && room(parts[2])));
    }
    if (url.protocol !== "https:" || url.hostname !== "matrix.to") return false;
    const path = url.hash.slice(1).split("?")[0] ?? "";
    const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
    return parts.length === 2 && (
      (/^[!#]/.test(parts[0] ?? "") && (parts[1] ?? "").startsWith("$"))
      || ((parts[0] ?? "").startsWith("$") && /^[!#]/.test(parts[1] ?? ""))
    );
  } catch { return false; }
}

function current(request: EventNavigationRequest): boolean {
  return useEventNavigation.getState().request === request
    && useClientStore.getState().activeClientId === request.clientId
    && useNavigationStore.getState().revision === request.revision;
}

async function resolve(request: EventNavigationRequest): Promise<void> {
  try {
    const result = await resolveEventNavigation(request.clientId, request.address, request.eventId);
    if (!current(request)) return;
    if (result.view.clientId !== request.clientId) throw new Error("Account changed");
    const space = useSpaceStore.getState();
    const navigation = useNavigationStore.getState();
    // Reserve the request's final revision before publishing the destination so
    // synchronous subscribers cannot mistake our own navigation for cancellation.
    const ready = { ...request, result, status: "ready" as const, revision: navigation.revision + 1 };
    useEventNavigation.setState({ request: ready });
    const saved = request.replay ? navigation.entries[navigation.cursor]?.destination : undefined;
    const destination = { kind: "room" as const, roomId: result.view.roomId,
      context: saved?.kind === "room" ? saved.context : { spaceId: space.activeSpaceId, otherRooms: space.activeMetaSpace === "otherRooms" } };
    useNavigationStore.setState({ revision: ready.revision, pending: { destination, automatic: false,
      exactTarget: "event", resolvedEventId: result.eventId, replay: request.replay }, notice: null });
  } catch (error) {
    if (!current(request)) return;
    failEventRequest(request, error instanceof CoreCommandError && error.kind === "Crypto" ? "keys" : "unavailable");
  }
}

function focusOrigin(trigger?: HTMLElement): VisitView {
  if (!trigger) return {};
  const link = trigger.closest<HTMLAnchorElement>("a[href]");
  const sourceRow = trigger.closest<HTMLElement>("[data-search-event-id]") ?? trigger.closest<HTMLElement>("[data-timeline-remote-event-id]");
  const linkHref = link?.getAttribute("href") ?? undefined;
  const matchingLinks = sourceRow && linkHref
    ? Array.from(sourceRow.querySelectorAll<HTMLAnchorElement>("a[href]")).filter((anchor) => anchor.getAttribute("href") === linkHref) : [];
  const thread = trigger.closest<HTMLElement>("[data-thread-root-id]");
  const pin = trigger.closest<HTMLElement>("[data-pin-event-id]");
  return {
    inboxRow: trigger.closest<HTMLElement>("[data-inbox-row]")?.dataset.inboxRow,
    ...(pin ? { directory: "pins", pinEventId: pin.dataset.pinEventId } : {}),
    searchEventId: trigger.closest<HTMLElement>("[data-search-event-id]")?.dataset.searchEventId,
    timelineEventId: trigger.closest<HTMLElement>("[data-timeline-remote-event-id]")?.dataset.timelineRemoteEventId,
    linkHref, linkOrdinal: link ? Math.max(0, matchingLinks.indexOf(link)) : undefined,
    ...(thread ? { threadRootId: thread.dataset.threadRootId } : {}),
  };
}

function startRequest(request: Omit<EventNavigationRequest, "revision" | "status">) {
  const revision = useNavigationStore.getState().revision + 1;
  const next: EventNavigationRequest = { ...request, revision,
    status: useClientStore.getState().activeClientId === request.clientId ? "resolving" : "choosing" };
  useEventNavigation.setState({ request: next, returning: null });
  useNavigationStore.setState({ pending: null, notice: null, revision });
  if (next.status === "resolving") void resolve(next);
}

export function openFocusedEvent(clientId: string, address: string, eventId: string | null, trigger?: HTMLElement, notificationId?: string): void {
  const active = useClientStore.getState().activeClientId;
  if (!active) return;
  const focus = focusOrigin(trigger);
  useNavigationStore.getState().capture(focus);
  const { entries, cursor, destination, pending } = useNavigationStore.getState();
  const origin = entries[cursor] ?? { clientId: active, destination: pending?.destination ?? destination, ...focus };
  if (notificationId && active !== clientId) void useClientStore.getState().switchAccount(clientId);
  startRequest({ clientId, address, eventId, origin, notificationId, startupFallback: pending?.startup, checkpoint: { entries, cursor } });
}

export function finishEventPlacement(revision: number | undefined, failed = false): void {
  const request = useEventNavigation.getState().request;
  if (request?.status !== "ready" || request.revision !== revision || !current(request) || request.placementFinished) return;
  if (failed) { failEventRequest(request, "unavailable"); return; }
  useEventNavigation.setState({ request: { ...request, placementFinished: true, checkpoint: undefined } });
}

function failEventRequest(request: EventNavigationRequest, failure: EventNavigationRequest["failure"]) {
  if (request.replay) { skipHistoryVisit(request.replay); return; }
  const { activeClientId, clientIds, switchAccount } = useClientStore.getState();
  const { origin, checkpoint } = request;
  if (checkpoint && (activeClientId !== origin.clientId || request.status === "ready" || checkpoint.cursor < 0)) {
    const keep = (entry: NavigationVisit) => clientIds.includes(entry.clientId);
    const entries = checkpoint.entries.filter(keep);
    const cursor = checkpoint.entries.slice(0, checkpoint.cursor + 1).filter(keep).length - 1;
    useNavigationStore.setState({ entries, cursor });
    if (entries[cursor]) restoreVisit(cursor, -1, true);
    else if (clientIds.includes(origin.clientId)) {
      if (activeClientId !== origin.clientId) void switchAccount(origin.clientId);
      useNavigationStore.setState(s => ({ revision: s.revision + 1, pending: { destination: origin.destination,
        automatic: true, startup: request.startupFallback }, notice: null }));
    }
  }
  useEventNavigation.setState({ request: { ...request, revision: useNavigationStore.getState().revision,
    status: "failed", failure, checkpoint: undefined } });
}

export function openMatrixEventLink(address: string, clientId: string, trigger?: HTMLElement): boolean {
  if (!isMatrixEventLink(address)) return false;
  openFocusedEvent(clientId, address, null, trigger);
  return true;
}

export function retryEventNavigation(clientId?: string): void {
  const previous = useEventNavigation.getState().request;
  if (!previous) return;
  const selected = clientId ?? previous.clientId;
  if (!useClientStore.getState().clientIds.includes(selected)) return;
  if ((previous.notificationId || previous.origin.inboxRow || previous.origin.pinEventId) && selected !== previous.clientId) return;
  // An account change is allowed only by the explicit account button.
  useEventNavigation.setState({ request: null });
  if (selected !== useClientStore.getState().activeClientId) void useClientStore.getState().switchAccount(selected);
  if (selected !== useClientStore.getState().activeClientId) return;
  const { entries, cursor } = useNavigationStore.getState();
  startRequest({ ...previous, clientId: selected, result: undefined, failure: undefined, placementFinished: false,
    checkpoint: { entries, cursor } });
}

function restoreVisit(cursor: number, direction: HistoryDirection, restoreSnapshot = false) {
  const navigation = useNavigationStore.getState();
  const entry = navigation.entries[cursor];
  if (!entry) return;
  if (useClientStore.getState().activeClientId !== entry.clientId) void useClientStore.getState().switchAccount(entry.clientId);
  const source = navigation.entries[navigation.cursor];
  useNavigationStore.setState({ cursor });
  if (!restoreSnapshot && entry.eventId && entry.destination.kind === "room" && !entry.directory && !entry.search && !entry.linkHref) {
    startRequest({ clientId: entry.clientId, address: entry.destination.roomId, eventId: entry.eventId, origin: entry, replay: direction, focusBack: source?.directory === "pins" });
    return;
  }
  const revision = useNavigationStore.getState().revision + 1;
  useEventNavigation.setState({ request: null, returning: { ...entry, revision } });
  const eventId = entry.searchEventId || entry.threadRootId || entry.position ? undefined : entry.timelineEventId ?? entry.eventId;
  useNavigationStore.setState({ revision, notice: null, pending: { destination: entry.destination, eventId,
    exactTarget: "room", automatic: false, replay: direction } });
}

export function traverseHistory(direction: HistoryDirection): void {
  const navigation = useNavigationStore.getState();
  const cursor = navigation.cursor + direction;
  if (!navigation.entries[cursor]) return;
  navigation.capture();
  restoreVisit(cursor, direction);
}

export function skipHistoryVisit(direction: HistoryDirection): void {
  const { cursor, entries } = useNavigationStore.getState();
  const next = entries.filter((_, index) => index !== cursor);
  useNavigationStore.setState({ entries: next });
  if (!next.length) {
    useNavigationStore.setState({ cursor: -1 });
    useNavigationStore.getState().showInbox();
    return;
  }
  const index = direction < 0 ? Math.max(0, cursor - 1) : Math.min(cursor, next.length - 1);
  restoreVisit(index, direction);
}

export function returnFromEventNavigation(): void { traverseHistory(-1); }

useNavigationStore.subscribe((navigation, previous) => {
  const request = useEventNavigation.getState().request;
  if (navigation.revision === previous.revision) return;
  if (request && request.revision !== navigation.revision) useEventNavigation.setState({ request: null });
  const returning = useEventNavigation.getState().returning;
  if (returning && returning.revision !== navigation.revision) useEventNavigation.setState({ returning: null });
});
