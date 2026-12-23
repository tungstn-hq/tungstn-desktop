import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ArchivedThreadDraft, DraftSnapshot, LocalDraft, ThreadDraftSubmission } from "./local-draft-types";

interface DraftCipher {
  encrypt(value: string): Buffer;
  decrypt(value: Buffer): string;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function identity(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value || value.length > 2048) throw new Error("Invalid draft identity");
}

function syncDirectory(directory: string, flush: typeof fsyncSync) {
  // Windows cannot open a directory for fsync. The staged file was flushed before replacement.
  if (process.platform === "win32") return;
  const fd = openSync(directory, "r");
  try { flush(fd); } finally { closeSync(fd); }
}

function draftAfterArchive(roomId: string, threadRootId: string, revision: number, held?: ArchivedThreadDraft): LocalDraft {
  const retained = held?.revision === revision && held.submission.gifUrl ? held : undefined;
  return { version: 2, roomId, threadRootId, revision: revision + 1, updatedAt: 0, text: retained?.text ?? "", reply: null,
    ...(retained?.cursorPosition !== undefined && { cursorPosition: retained.cursorPosition }) };
}

const archiveFileSuffix = /^(?:(\d+)\.)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.held$/i;

export function validateDraft(value: unknown): asserts value is LocalDraft {
  if (!value || typeof value !== "object") throw new Error("Invalid draft");
  const draft = value as Partial<LocalDraft>;
  identity(draft.roomId);
  if (draft.version === 2) identity(draft.threadRootId);
  else if (draft.version !== 1 || draft.threadRootId !== undefined || draft.submission !== undefined) throw new Error("Invalid draft destination");
  if (draft.submission !== undefined && (!draft.submission || typeof draft.submission.id !== "string"
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(draft.submission.id)
    || !Number.isSafeInteger(draft.submission.revision) || draft.submission.revision < 1
    || (draft.submission.gifUrl !== undefined && (typeof draft.submission.gifUrl !== "string"
      || !draft.submission.gifUrl.trim() || draft.submission.gifUrl.length > 2000))
    || draft.submission.revision > (draft.revision ?? 0))) throw new Error("Invalid draft submission");
  if (!Number.isSafeInteger(draft.revision) || (draft.revision ?? -1) < 0
    || !Number.isFinite(draft.updatedAt) || typeof draft.text !== "string" || draft.text.length > 2000
    || (draft.cursorPosition !== undefined && (!Number.isSafeInteger(draft.cursorPosition)
      || draft.cursorPosition < 0 || draft.cursorPosition > draft.text.length))
    || (draft.reply !== null && (!draft.reply || typeof draft.reply.remote_event_id !== "string"
      || typeof draft.reply.sender_id !== "string" || (draft.reply.sender_name !== null && typeof draft.reply.sender_name !== "string")))) {
    throw new Error("Invalid draft");
  }
  if (JSON.stringify(value).length > 16384) throw new Error("Draft exceeds storage limit");
}

// UI-only data. Matrix sends and retries remain owned by the core outbox.
// Synchronous, bounded writes serialize revisions and are acknowledged only after
// file fsync and, on POSIX, directory fsync. The cipher never falls back to plaintext.
export class LocalDraftRepository {
  private readonly epochs = new Map<string, string>();
  constructor(private readonly root: string, private readonly cipher: DraftCipher, private readonly flushDirectoryFd = fsyncSync) {}

  private accountPath(clientId: string): string {
    identity(clientId);
    return path.join(this.root, digest(clientId));
  }

  private epoch(clientId: string): string {
    let value = this.epochs.get(clientId);
    if (!value) { value = randomUUID(); this.epochs.set(clientId, value); }
    return value;
  }

  private file(clientId: string, roomId: string, threadRootId?: string): string {
    identity(roomId);
    if (threadRootId !== undefined) identity(threadRootId);
    const name = threadRootId === undefined ? digest(roomId) : `thread-${digest(JSON.stringify([roomId, threadRootId]))}`;
    return path.join(this.accountPath(clientId), `${name}.draft`);
  }

  private readFile(file: string, roomId: string, threadRootId?: string): LocalDraft {
    const draft: unknown = JSON.parse(this.cipher.decrypt(readFileSync(file)));
    validateDraft(draft);
    if (draft.roomId !== roomId || draft.threadRootId !== threadRootId) throw new Error("Draft identity mismatch");
    return draft;
  }

  read(clientId: string, roomId: string, threadRootId?: string): DraftSnapshot {
    const file = this.file(clientId, roomId, threadRootId);
    const epoch = this.epoch(clientId);
    const draft = existsSync(file) ? this.readFile(file, roomId, threadRootId) : null;
    const directory = path.dirname(file);
    if (threadRootId === undefined || !existsSync(directory)) return { epoch, draft };
    const prefix = path.basename(file) + ".";
    const archived: ArchivedThreadDraft[] = [];
    const unreadableArchivedIds: string[] = [];
    let latestRevision = 0;
    for (const name of readdirSync(directory)) {
      if (!name.startsWith(prefix)) continue;
      const suffix = archiveFileSuffix.exec(name.slice(prefix.length));
      if (!suffix) continue;
      const [, revision, id] = suffix;
      if (revision && Number.isSafeInteger(Number(revision))) latestRevision = Math.max(latestRevision, Number(revision));
      try {
        const held = this.readFile(path.join(directory, name), roomId, threadRootId);
        if (held.version !== 2 || !held.submission || held.submission.id !== id || (revision && held.revision !== Number(revision))) {
          throw new Error("Invalid archived thread submission");
        }
        latestRevision = Math.max(latestRevision, held.revision);
        archived.push({ ...held, submission: held.submission });
      } catch {
        // The filename still fences this UUID if its ciphertext or historical key is unavailable.
        unreadableArchivedIds.push(id!);
      }
    }
    archived.sort((a, b) => a.revision - b.revision);
    const active = draft ?? (latestRevision ? draftAfterArchive(roomId, threadRootId, latestRevision, archived.at(-1)) : null);
    return { epoch, draft: active, ...(archived.length ? { archived } : {}), ...(unreadableArchivedIds.length ? { unreadableArchivedIds } : {}) };
  }

  archiveThread(clientId: string, epoch: string, roomId: string, rootId: string, submission: ThreadDraftSubmission): DraftSnapshot {
    identity(rootId);
    if (epoch !== this.epoch(clientId)) throw new Error("Draft session has expired");
    const snapshot = this.read(clientId, roomId, rootId);
    const active = snapshot.draft;
    const archived = snapshot.archived ?? [];
    if (snapshot.unreadableArchivedIds?.includes(submission.id)) throw new Error("Submission has already been archived");
    const existing = archived.find((item) => item.submission.id === submission.id && item.revision === submission.revision);
    if (existing && active?.revision === existing.revision + 1 && !active.reply && !active.submission
      && active.text === (existing.submission.gifUrl ? existing.text : "")) return snapshot;
    if (active?.version !== 2 || !active.submission || active.submission.id !== submission.id
      || active.revision !== submission.revision || active.submission.revision !== submission.revision || existing) {
      throw new Error("Saved draft changed before archiving");
    }
    const held = { ...active, submission: active.submission };
    const file = this.file(clientId, roomId, rootId);
    const archive = file + "." + held.revision + "." + held.submission.id + ".held";
    // Moving the already-fsynced ciphertext is the entire transition. On reopen
    // the latest archive supplies the revision floor of a new, empty editor.
    renameSync(file, archive);
    try { syncDirectory(path.dirname(file), this.flushDirectoryFd); } catch (error) { renameSync(archive, file); throw error; }
    return { ...snapshot, draft: draftAfterArchive(roomId, rootId, held.revision, held), archived: [...archived, held] };
  }

  write(clientId: string, epoch: string, draft: LocalDraft, resolvedSubmissionId?: string): void {
    validateDraft(draft);
    if (epoch !== this.epoch(clientId)) throw new Error("Draft session has expired");
    const { draft: previous, archived, unreadableArchivedIds } = this.read(clientId, draft.roomId, draft.threadRootId);
    const archivedIds = [...(unreadableArchivedIds ?? []), ...(archived ?? []).map((item) => item.submission.id)];
    if (archivedIds.some((id) => id === draft.submission?.id || id === resolvedSubmissionId)) {
      throw new Error("Submission has already been archived");
    }
    if (previous?.submission && !draft.submission && previous.submission.id !== resolvedSubmissionId) {
      throw new Error("Saved thread submission requires a delivery check");
    }
    if (draft.submission && previous && ((previous.submission && previous.submission.id !== resolvedSubmissionId)
      || previous.revision >= draft.revision)) {
      // A successful handoff write authorizes an IPC send of this exact revision.
      if (previous.submission?.id !== draft.submission.id || previous.revision !== draft.revision
        || previous.submission.revision !== draft.submission.revision || previous.submission.gifUrl !== draft.submission.gifUrl) {
        throw new Error("Saved draft changed before submission");
      }
    }
    if (previous && previous.revision >= draft.revision) {
      if (resolvedSubmissionId && (previous.submission || previous.text !== draft.text
        || (previous.cursorPosition ?? previous.text.length) !== (draft.cursorPosition ?? draft.text.length)
        || JSON.stringify(previous.reply) !== JSON.stringify(draft.reply))) throw new Error("Saved draft changed before resolution");
      return;
    }
    const directory = this.accountPath(clientId);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = this.file(clientId, draft.roomId, draft.threadRootId);
    const temporary = `${file}.tmp`;
    const encrypted = this.cipher.encrypt(JSON.stringify(draft));
    const fd = openSync(temporary, "w", 0o600);
    try { writeFileSync(fd, encrypted); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, file);
    syncDirectory(directory, this.flushDirectoryFd);
  }

  list(clientId: string): string[] {
    const directory = this.accountPath(clientId);
    if (!existsSync(directory)) return [];
    return readdirSync(directory).filter((name) => /^[a-f0-9]{64}\.draft$/.test(name)).flatMap((name) => {
      try {
        const draft: unknown = JSON.parse(this.cipher.decrypt(readFileSync(path.join(directory, name))));
        validateDraft(draft);
        return draft.text || draft.reply ? [draft.roomId] : [];
      } catch { return []; } // One unreadable room must not hide the other drafts.
    });
  }

  recover(clientId: string, roomId: string, threadRootId?: string, resolvedSubmissionId?: string): void {
    const file = this.file(clientId, roomId, threadRootId);
    if (existsSync(file) && threadRootId !== undefined) {
      let saved: LocalDraft | undefined;
      try { saved = this.readFile(file, roomId, threadRootId); } catch {
        // Keep the active bytes in place while secure storage itself is locked.
        this.cipher.encrypt("");
      }
      if (saved?.submission && saved.submission.id !== resolvedSubmissionId) throw new Error("Check the saved thread submission first");
      if (saved) return;
    }
    // Explicit user recovery retains the encrypted original for manual recovery.
    if (existsSync(file)) renameSync(file, `${file}.recovery-${randomUUID()}`);
  }

  clearAccount(clientId: string): void {
    this.epochs.set(clientId, randomUUID());
    rmSync(this.accountPath(clientId), { recursive: true, force: true });
  }
}
