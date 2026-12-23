import { create } from "zustand";
import { parseDestination, type Destination } from "./model";
import { captureVisit, sameDestination, type HistoryDirection, type NavigationVisit, type VisitView } from "./navigation-history";

const STORAGE_KEY = "tungstn-navigation-v1";

function readViews(): Record<string, Destination> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    if (!parsed || typeof parsed !== "object" || !("version" in parsed) || parsed.version !== 1
      || !("views" in parsed) || !parsed.views || typeof parsed.views !== "object") return {};
    return Object.fromEntries(Object.entries(parsed.views).flatMap(([key, value]) => {
      const destination = parseDestination(value);
      return destination ? [[key, destination]] : [];
    }));
  } catch { return {}; }
}

interface PendingDestination {
  destination: Destination;
  eventId?: string;
  automatic: boolean;
  startup?: boolean;
  exactTarget?: "room" | "event";
  resolvedEventId?: string;
  replay?: HistoryDirection;
}

interface NavigationState {
  clientId: string | null;
  destination: Destination;
  pending: PendingDestination | null;
  revision: number;
  notice: "unavailable" | "waiting" | null;
  views: Record<string, Destination>;
  entries: NavigationVisit[];
  cursor: number;
  activate: (clientId: string | null) => void;
  forgetAccounts: (ids: string[], clearSavedViews?: boolean) => void;
  capture: (view?: VisitView) => void;
  updateVisit: (clientId: string, roomId: string, view: VisitView) => void;
  request: (destination: Destination, eventId?: string, exactTarget?: "room" | "event") => void;
  record: (destination: Destination) => void;
  settle: (revision: number, destination: Destination) => void;
  showInbox: () => void;
}

let applying = false;
export function installNavigation(action: () => void): void {
  applying = true;
  try { action(); } finally { applying = false; }
}

export const useNavigationStore = create<NavigationState>((set, get) => {
  const save = (destination: Destination) => {
    const { clientId, views } = get();
    if (!clientId) return;
    const next = { ...views, [clientId]: destination };
    set({ views: next });
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, views: next })); } catch { /* Navigation still works without storage. */ }
  };
  const commit = (destination: Destination, eventId?: string) => {
    const { clientId, entries, cursor } = get();
    if (!clientId) return;
    const current = entries[cursor];
    if (current?.clientId === clientId && current.eventId === eventId && sameDestination(current.destination, destination)
      && !(eventId && (current.directory || current.search))) return;
    const next = entries.slice(0, cursor + 1);
    next.push({ clientId, destination, eventId });
    set({ entries: next, cursor: next.length - 1 });
  };
  const replaceCurrent = (visit: NavigationVisit) => {
    const { entries, cursor } = get();
    set({ entries: entries.map((entry, i) => i === cursor ? visit : entry) });
  };
  return {
    clientId: null, destination: { kind: "inbox" }, pending: null, revision: 0, notice: null, views: readViews(),
    entries: [], cursor: -1,
    capture: (view) => {
      const { clientId, cursor, entries, destination, pending } = get();
      const entry = entries[cursor];
      if (pending || !entry || entry.clientId !== clientId || !sameDestination(entry.destination, destination)) return;
      const captured = captureVisit(entry);
      if (view || captured !== entry) replaceCurrent({ ...captured, ...view });
    },
    updateVisit: (clientId, roomId, view) => {
      const { entries, cursor, pending } = get();
      const entry = entries[cursor];
      if (!pending && entry?.clientId === clientId && entry.destination.kind === "room" && entry.destination.roomId === roomId) {
        replaceCurrent({ ...entry, ...view });
      }
    },
    forgetAccounts: (ids, clearSavedViews = false) => {
      const { entries, cursor, views } = get();
      if (clearSavedViews) {
        const remaining = Object.fromEntries(Object.entries(views).filter(([id]) => !ids.includes(id)));
        set({ views: remaining });
        try {
          if (Object.keys(remaining).length) localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, views: remaining }));
          else localStorage.removeItem(STORAGE_KEY);
        } catch {
          // Ignore storage failures so remaining cleanup steps still execute.
        }
      }
      const keep = (entry: NavigationVisit) => !ids.includes(entry.clientId);
      set({ entries: entries.filter(keep), cursor: entries.slice(0, cursor + 1).filter(keep).length - 1 });
    },
    activate: (clientId) => {
      if (get().clientId === clientId) return;
      const startup = get().revision === 0;
      const destination = (clientId && get().views[clientId]) || { kind: "inbox" };
      set({ clientId, destination: { kind: "inbox" }, pending: clientId ? { destination, automatic: true, startup } : null, revision: get().revision + 1, notice: null });
    },
    request: (destination, eventId, exactTarget) => {
      get().capture();
      set({ pending: { destination, eventId, automatic: false, exactTarget }, revision: get().revision + 1, notice: null });
    },
    record: (destination) => {
      if (applying) return;
      get().capture();
      const revision = get().revision + 1;
      set({ destination, pending: destination.kind === "room" ? { destination, automatic: false } : null, revision, notice: null });
      save(destination);
      // A rail click selects its section then its remembered room in the same
      // handler. Only the final destination can become a visit.
      if (destination.kind !== "room") queueMicrotask(() => {
        if (get().revision === revision) commit(destination);
      });
    },
    settle: (revision, destination) => {
      if (revision !== get().revision) return;
      const pending = get().pending;
      if (!pending) return;
      if (!pending.replay) commit(destination, pending.resolvedEventId);
      set({ destination, pending: null, notice: null });
      save(destination);
    },
    showInbox: () => get().request({ kind: "inbox" }),
  };
});

export function removeObsoleteHomeStorage(): void {
  try { localStorage.removeItem("tungstn-home"); } catch { /* Storage can be disabled. */ }
}
