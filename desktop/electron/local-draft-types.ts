import type { DraftFlushMode } from "./quit-preparation";
export interface DraftReply {
  remote_event_id: string;
  sender_id: string;
  sender_name: string | null;
}

export interface ThreadDraftSubmission {
  id: string;
  revision: number;
  /** The GIF picker sends this as a separate message and keeps the editor text. */
  gifUrl?: string;
}

export type LocalDraft = ({ version: 1; threadRootId?: never; submission?: never } |
  { version: 2; threadRootId: string; submission?: ThreadDraftSubmission }) & {
  roomId: string;
  revision: number;
  updatedAt: number;
  text: string;
  /** Offset in the draft text. Older drafts open at the end of their text. */
  cursorPosition?: number;
  reply: DraftReply | null;
};

export type ArchivedThreadDraft = Extract<LocalDraft, { version: 2 }> & { submission: ThreadDraftSubmission };

export interface DraftSnapshot {
  epoch: string;
  draft: LocalDraft | null;
  archived?: ArchivedThreadDraft[];
  unreadableArchivedIds?: string[];
}

export interface LocalDraftApi {
  onFlushRequested?(callback: (mode: DraftFlushMode) => Promise<boolean>): () => void;
  read(clientId: string, roomId: string, threadRootId?: string): Promise<DraftSnapshot>;
  write(clientId: string, epoch: string, draft: LocalDraft, resolvedSubmissionId?: string): Promise<void>;
  archiveThread(clientId: string, epoch: string, roomId: string, rootId: string, submission: ThreadDraftSubmission): Promise<DraftSnapshot>;
  list(clientId: string): Promise<string[]>;
  recover(clientId: string, roomId: string, threadRootId?: string, resolvedSubmissionId?: string): Promise<void>;
  clearAccount(clientId: string): Promise<void>;
}
