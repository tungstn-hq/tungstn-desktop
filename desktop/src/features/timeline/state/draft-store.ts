import { create } from "zustand";
import { localDraftApi, type ArchivedThreadDraft, type LocalDraft } from "@/core/platform/local-drafts";
import type { TimelineEventData } from "@/core/types";
import { isEphemeralSlashCommandDraft } from "../model/composer-slash-hygiene";

type DraftEdits = Partial<Pick<LocalDraft, "text" | "reply" | "cursorPosition">>;

function hasVisibleDraft(draft: Pick<LocalDraft, "text" | "reply">): boolean {
  return Boolean(draft.reply || (draft.text && !isEphemeralSlashCommandDraft(draft)));
}

interface DraftEntry {
  draft: LocalDraft;
  archived?: ArchivedThreadDraft[];
  unreadableArchivedIds?: string[];
  resolvedSubmissionId?: string;
  editRevision: number;
  edited: DraftEdits;
  epoch: string | null;
  loaded: boolean;
  dirty: boolean;
  error: boolean;
}

interface DraftState {
  entries: Record<string, DraftEntry>;
  roomIds: Record<string, string[]>;
  submissions: Record<string, "pending" | "failed" | "unknown" | "archiveFailed">;
}

export const useDraftStore = create<DraftState>(() => ({ entries: {}, roomIds: {}, submissions: {} }));
const loads = new Map<string, Promise<void>>();
const writes = new Map<string, Promise<void>>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const accountRevisions = new Map<string, number>();
export const draftKey = (clientId: string, roomId: string, threadRootId?: string): string =>
  JSON.stringify(threadRootId === undefined ? [clientId, roomId] : [clientId, roomId, threadRootId]);

function put(clientId: string, roomId: string, entry: DraftEntry): void {
  const key = draftKey(clientId, roomId, entry.draft.threadRootId);
  useDraftStore.setState((state) => {
    const entries = { ...state.entries, [key]: entry };
    // The room-list pencil opens the main composer. Thread drafts belong to their pane.
    if (entry.draft.threadRootId !== undefined) return { entries };
    const ids = state.roomIds[clientId] ?? [];
    const hasDraft = hasVisibleDraft(entry.draft);
    if (state.roomIds[clientId] && ids.includes(roomId) === hasDraft) return { entries };
    const nextIds = hasDraft ? [...ids, roomId] : ids.filter(id => id !== roomId);
    return { entries, roomIds: { ...state.roomIds, [clientId]: nextIds } };
  });
}

export async function loadDraftIndex(clientId: string): Promise<void> {
  const revision = accountRevisions.get(clientId);
  try {
    const ids = await localDraftApi().list(clientId);
    if (revision !== accountRevisions.get(clientId)) return;
    useDraftStore.setState((state) => {
      const current = new Set(ids);
      for (const [key, entry] of Object.entries(state.entries)) {
        const [account, roomId] = JSON.parse(key) as [string, string];
        if (account !== clientId || entry.draft.threadRootId !== undefined) continue;
        if (hasVisibleDraft(entry.draft)) current.add(roomId); else current.delete(roomId);
      }
      return { roomIds: { ...state.roomIds, [clientId]: [...current] } };
    });
  } catch { /* The composer exposes individual storage failures with retry. */ }
}

export function loadDraft(clientId: string, roomId: string, threadRootId?: string): Promise<void> {
  const key = draftKey(clientId, roomId, threadRootId);
  const entry = useDraftStore.getState().entries[key];
  if (entry?.loaded) return Promise.resolve();
  const pending = loads.get(key);
  if (pending) return pending;
  const generation = accountRevisions.get(clientId);
  const request = (async () => {
    try {
      const snapshot = await localDraftApi().read(clientId, roomId, threadRootId);
      if (generation !== accountRevisions.get(clientId)) return;
      const current = useDraftStore.getState().entries[key];
      const savedId = snapshot.draft?.submission?.id;
      const hasInMemoryEdits = Boolean(
        current?.dirty || (current?.edited && Object.keys(current.edited).length > 0),
      );
      const mergeEdits = hasInMemoryEdits && (!savedId || current?.resolvedSubmissionId === savedId);
      const draft = mergeEdits ? {
        ...(snapshot.draft ?? emptyDraft(roomId, threadRootId)),
        ...current!.edited,
        updatedAt: current!.draft.updatedAt,
        revision: Math.max(current!.draft.revision, (snapshot.draft?.revision ?? 0) + 1),
      } : snapshot.draft ?? emptyDraft(roomId, threadRootId);
      if (mergeEdits && savedId && draft.version === 2) delete draft.submission;
      put(clientId, roomId, { draft, archived: snapshot.archived, unreadableArchivedIds: snapshot.unreadableArchivedIds, resolvedSubmissionId: current?.resolvedSubmissionId,
        editRevision: current?.editRevision ?? 0, edited: {}, epoch: snapshot.epoch, loaded: true, dirty: Boolean(mergeEdits && !isEphemeralSlashCommandDraft(draft)), error: false });
    } catch {
      if (generation !== accountRevisions.get(clientId)) return;
      const current = useDraftStore.getState().entries[key];
      put(clientId, roomId, { ...current, draft: current?.draft ?? emptyDraft(roomId, threadRootId), editRevision: current?.editRevision ?? 0, edited: current?.edited ?? {}, epoch: null, loaded: false, dirty: current?.dirty ?? false, error: true });
    }
  })().finally(() => { if (loads.get(key) === request) loads.delete(key); });
  loads.set(key, request);
  return request;
}

function emptyDraft(roomId: string, threadRootId?: string): LocalDraft {
  const destination = threadRootId === undefined ? { version: 1 as const } : { version: 2 as const, threadRootId };
  return { ...destination, roomId, text: "", reply: null, revision: 0, updatedAt: Date.now() };
}

export async function selectThreadDraftReply(clientId: string, roomId: string, rootId: string,
  { remote_event_id, sender_id, sender_name }: Pick<TimelineEventData, "remote_event_id" | "sender_id" | "sender_name">) {
  if (!remote_event_id) return;
  const generation = accountRevisions.get(clientId);
  await loadDraft(clientId, roomId, rootId);
  if (generation === accountRevisions.get(clientId)) {
    changeDraft(clientId, roomId, { reply: { remote_event_id, sender_id, sender_name } }, rootId);
  }
}

export function changeDraft(clientId: string, roomId: string, patch: DraftEdits, threadRootId?: string): void {
  const key = draftKey(clientId, roomId, threadRootId);
  const state = useDraftStore.getState();
  const previous = state.entries[key];
  const draft = previous?.draft ?? emptyDraft(roomId, threadRootId);
  if (draft.submission || state.submissions[key] === "pending") return; // The submitted revision stays recoverable even after restart.
  const edits = { ...patch };
  if (edits.text === draft.text) delete edits.text;
  const textChanged = edits.text !== undefined;
  const contentChanged = textChanged || edits.reply !== undefined;
  if (textChanged || edits.cursorPosition !== undefined) {
    const length = (edits.text ?? draft.text).length;
    const position = edits.cursorPosition ?? length;
    edits.cursorPosition = Number.isFinite(position) ? Math.max(0, Math.min(Math.trunc(position), length)) : length;
  }
  if (!contentChanged && (edits.cursorPosition === undefined || edits.cursorPosition === (draft.cursorPosition ?? draft.text.length))) return;
  const nextDraft: LocalDraft = { ...draft, ...edits, revision: draft.revision + 1, updatedAt: Date.now() };
  const ephemeral = isEphemeralSlashCommandDraft(nextDraft);
  put(clientId, roomId, {
    ...previous,
    // Moving the caret needs a durable write, but an in-flight send still owns the same message content.
    editRevision: (previous?.editRevision ?? 0) + (contentChanged ? 1 : 0),
    edited: { ...previous?.edited, ...edits },
    draft: nextDraft,
    epoch: previous?.epoch ?? null, loaded: previous?.loaded ?? false, dirty: !ephemeral, error: previous?.error ?? false,
  });
  clearTimeout(timers.get(key));
  if (ephemeral) {
    timers.delete(key);
    return;
  }
  timers.set(key, setTimeout(() => { timers.delete(key); void flushDraft(clientId, roomId, threadRootId); }, 250));
}

export function clearSubmittedDraft(clientId: string, roomId: string, revision: number, threadRootId?: string): boolean {
  const current = useDraftStore.getState().entries[draftKey(clientId, roomId, threadRootId)];
  if (current?.editRevision !== revision) return false;
  changeDraft(clientId, roomId, { text: "", reply: null }, threadRootId);
  void flushDraft(clientId, roomId, threadRootId);
  return true;
}

/** Persist the handoff before IPC so a restarted editor asks about this exact send. */
export function beginThreadSubmission(clientId: string, roomId: string, rootId: string, id: string, gifUrl?: string): LocalDraft | undefined {
  const key = draftKey(clientId, roomId, rootId);
  const entry = useDraftStore.getState().entries[key];
  if (!entry?.loaded || entry.resolvedSubmissionId || entry.draft.version !== 2 || entry.draft.submission) return;
  if (gifUrl === undefined ? !entry.draft.text.trim() : !gifUrl.trim() || gifUrl.length > 2000) return;
  const revision = entry.draft.revision + 1;
  const draft = { ...entry.draft, revision, updatedAt: Date.now(), submission: { id, revision, ...(gifUrl && { gifUrl }) } };
  put(clientId, roomId, { ...entry, draft, dirty: true });
  return draft;
}

export async function finishThreadSubmission(
  clientId: string,
  roomId: string,
  rootId: string,
  id: string,
  accepted: boolean,
  onCommitted?: () => void,
) {
  const key = draftKey(clientId, roomId, rootId);
  const entry = useDraftStore.getState().entries[key];
  if (entry?.draft.submission?.id !== id || entry.draft.version !== 2) return;
  const { submission, ...draft } = entry.draft;
  const clear = accepted && draft.revision === submission.revision;
  const acceptedPatch = { text: submission.gifUrl ? draft.text : "", reply: null,
    cursorPosition: submission.gifUrl ? draft.cursorPosition ?? draft.text.length : 0 };
  put(clientId, roomId, {
    ...entry, dirty: true, resolvedSubmissionId: id, editRevision: entry.editRevision + 1,
    edited: clear ? acceptedPatch : entry.edited,
    draft: { ...draft, revision: draft.revision + 1, updatedAt: Date.now(), ...(clear ? acceptedPatch : {}) },
  });
  onCommitted?.();
  await flushDraft(clientId, roomId, rootId);
}

/** No IPC was issued. Preserve the edit at its previous revision so a stale writer cannot replace a newer disk record. */
export function restoreUnwrittenThreadDraft(clientId: string, roomId: string, rootId: string, id: string) {
  const entry = useDraftStore.getState().entries[draftKey(clientId, roomId, rootId)];
  if (entry?.draft.version !== 2 || entry.draft.submission?.id !== id) return;
  const { submission, ...draft } = entry.draft;
  put(clientId, roomId, { ...entry, draft: { ...draft, revision: submission.revision - 1 },
    resolvedSubmissionId: id, dirty: true, error: true });
}

export async function archiveThreadDraft(clientId: string, roomId: string, rootId: string, id: string) {
  const key = draftKey(clientId, roomId, rootId);
  const entry = useDraftStore.getState().entries[key];
  const submission = entry?.draft.submission;
  if (!entry?.epoch || !submission || submission.id !== id) throw new Error("Thread draft changed");
  const generation = accountRevisions.get(clientId);
  const snapshot = await localDraftApi().archiveThread(clientId, entry.epoch, roomId, rootId, submission);
  if (generation !== accountRevisions.get(clientId) || useDraftStore.getState().entries[key]?.draft.submission?.id !== id) return false;
  if (!snapshot.draft || !snapshot.archived?.some((item) => item.submission.id === id)) throw new Error("Submission archive unavailable");
  put(clientId, roomId, { draft: snapshot.draft, archived: snapshot.archived, unreadableArchivedIds: snapshot.unreadableArchivedIds, epoch: snapshot.epoch,
    editRevision: entry.editRevision + 1, edited: {}, loaded: true, dirty: false, error: false });
  return true;
}

export async function flushDraft(clientId: string, roomId: string, threadRootId?: string): Promise<void> {
  const key = draftKey(clientId, roomId, threadRootId);
  clearTimeout(timers.get(key));
  timers.delete(key);
  if (!useDraftStore.getState().entries[key] && !loads.has(key)) return;
  await loadDraft(clientId, roomId, threadRootId);
  await writes.get(key);
  const entry = useDraftStore.getState().entries[key];
  if (!entry?.dirty || !entry.epoch || isEphemeralSlashCommandDraft(entry.draft)) return;
  const generation = accountRevisions.get(clientId);
  const request = (async () => {
    try {
      let writing = entry;
      if (entry.resolvedSubmissionId) {
        // The encrypted rename may have succeeded even when directory fsync failed.
        // Release the exact persisted handoff at a strictly newer revision.
        const saved = await localDraftApi().read(clientId, roomId, threadRootId);
        const latest = useDraftStore.getState().entries[key];
        if (generation !== accountRevisions.get(clientId) || !latest || saved.epoch !== latest.epoch
          || latest.resolvedSubmissionId !== entry.resolvedSubmissionId) return;
        writing = latest;
        if (saved.draft?.submission?.id === entry.resolvedSubmissionId && saved.draft.revision >= latest.draft.revision) {
          writing = { ...latest, draft: { ...latest.draft, revision: saved.draft.revision + 1 } };
          put(clientId, roomId, writing);
        }
      }
      await localDraftApi().write(clientId, writing.epoch!, writing.draft, writing.resolvedSubmissionId);
      const current = useDraftStore.getState().entries[key];
      if (generation !== accountRevisions.get(clientId) || !current) return;
      if (current.draft.revision === writing.draft.revision) {
        put(clientId, roomId, { ...current, resolvedSubmissionId: undefined, dirty: false, error: false });
      } else if (writing.resolvedSubmissionId && current.resolvedSubmissionId === writing.resolvedSubmissionId) {
        put(clientId, roomId, { ...current, resolvedSubmissionId: undefined, error: false });
      }
    } catch {
      const current = useDraftStore.getState().entries[key];
      if (generation === accountRevisions.get(clientId) && current) put(clientId, roomId, { ...current, error: true });
    }
  })();
  writes.set(key, request);
  await request;
  if (writes.get(key) === request) writes.delete(key);
}

export async function flushAllDrafts(): Promise<void> {
  await Promise.all(Object.keys(useDraftStore.getState().entries).map((key) => {
    const [clientId, roomId, threadRootId] = JSON.parse(key) as [string, string, string?];
    return flushDraft(clientId, roomId, threadRootId);
  }));
}

export async function removeAccountDrafts(clientId: string, clearDisk = true): Promise<void> {
  accountRevisions.set(clientId, (accountRevisions.get(clientId) ?? 0) + 1);
  for (const key of loads.keys()) if ((JSON.parse(key) as string[])[0] === clientId) loads.delete(key);
  for (const [key, timer] of timers) {
    if ((JSON.parse(key) as string[])[0] !== clientId) continue;
    clearTimeout(timer);
    timers.delete(key);
  }
  useDraftStore.setState((state) => ({
    entries: Object.fromEntries(Object.entries(state.entries).filter(([key]) => (JSON.parse(key) as string[])[0] !== clientId)),
    roomIds: { ...state.roomIds, [clientId]: [] },
    submissions: Object.fromEntries(Object.entries(state.submissions).filter(([key]) => (JSON.parse(key) as string[])[0] !== clientId)),
  }));
  if (clearDisk) await localDraftApi().clearAccount(clientId);
}

export async function recoverDraft(clientId: string, roomId: string, threadRootId?: string): Promise<void> {
  const key = draftKey(clientId, roomId, threadRootId);
  const previous = useDraftStore.getState().entries[key];
  if (previous?.draft.submission) return;
  const generation = accountRevisions.get(clientId);
  await localDraftApi().recover(clientId, roomId, threadRootId, previous?.resolvedSubmissionId);
  if (generation !== accountRevisions.get(clientId)) return;
  const current = useDraftStore.getState().entries[key];
  if (current?.draft.submission) return;
  if (current) {
    // The encrypted file was backed up. Rebuild it from the current editor,
    // including a confirmed clear, or just the user's edits if reading failed.
    const edited = current.loaded
      ? { text: current.draft.text, reply: current.draft.reply, cursorPosition: current.draft.cursorPosition }
      : current.edited;
    put(clientId, roomId, { ...current, edited, loaded: false, epoch: null });
  }
  await loadDraft(clientId, roomId, threadRootId);
  await flushDraft(clientId, roomId, threadRootId);
}
