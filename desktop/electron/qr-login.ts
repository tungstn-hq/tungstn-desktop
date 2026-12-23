import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from "electron";
import type { CoreCommandId } from "./core-command-ids";

const QR_COMMANDS = [
  "begin_qr_login", "qr_login_status", "list_qr_logins",
  "submit_qr_login_code", "cancel_qr_login", "release_qr_login", "continue_qr_login",
] as const satisfies readonly CoreCommandId[];
export type QrLoginCommand = typeof QR_COMMANDS[number];

export function isQrLoginCommand(command: string): command is QrLoginCommand {
  return QR_COMMANDS.some((candidate) => candidate === command);
}

interface Options {
  invoke: (command: CoreCommandId, args: unknown) => Promise<unknown>;
  isTrustedIpcSender: (event: IpcMainInvokeEvent) => boolean;
}

class QrLoginFailure extends Error {
  constructor(readonly category: "inactive_document" | "sidecar_unavailable" | "invalid_response", message: string) {
    super(message);
  }
}

export function qrFailureCategory(error: unknown): string {
  return error instanceof QrLoginFailure ? error.category : "request_rejected";
}

interface Generation { active: boolean }
interface WindowOwner {
  loaded: boolean;
  hidden: boolean;
  generation: Generation | null;
}
interface Lease {
  owner: Generation | null;
  terminal: boolean;
  reviewedBy: Generation | null;
}

// Inspect only the transport envelope here. SDK progress and terminal outcomes
// stay owned by core; this layer neither derives readiness nor adopts accounts.
interface Progress { stage: string; [key: string]: unknown }
interface Snapshot { attempt_id: string; progress: Progress }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid QR sign-in request.");
  return value as Record<string, unknown>;
}

function attemptId(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new Error("Invalid QR sign-in attempt.");
  return value;
}

function progress(value: unknown): Progress {
  const data = record(value);
  switch (data.stage) {
    case "starting": case "showing_qr": case "confirm_code":
    case "waiting_for_approval": case "receiving_secrets": case "cancelling":
      return data as Progress;
    case "finished":
      if (data.outcome && typeof data.outcome === "object") return data as Progress;
  }
  return { stage: "unknown" };
}

/** Document-bound transport authority, separate from core's retained cleanup leases. */
export class QrLoginService {
  private readonly windows = new Map<WebContents, WindowOwner>();
  private readonly leases = new Map<string, Lease>();
  private operations: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(private readonly options: Options) {}

  /** Attach before loading the document, including in development. */
  attachWindow(win: BrowserWindow): void {
    const contents = win.webContents;
    if (this.windows.has(contents)) return;
    const owner: WindowOwner = { loaded: false, hidden: false, generation: null };
    this.windows.set(contents, owner);
    const admit = () => {
      if (!this.closed && owner.loaded && !owner.hidden && !owner.generation) {
        owner.generation = { active: true };
      }
    };
    contents.on("did-start-navigation", (details) => {
      if (!details.isMainFrame || details.isSameDocument) return;
      owner.loaded = false;
      this.retire(owner);
    });
    contents.on("dom-ready", () => { owner.loaded = true; admit(); });
    contents.on("render-process-gone", () => { owner.loaded = false; this.retire(owner); });
    contents.once("destroyed", () => {
      this.retire(owner);
      this.windows.delete(contents);
    });
    const hide = () => { owner.hidden = true; this.retire(owner); };
    // Ordinary close hides Tungstn in the tray; it does not destroy WebContents.
    win.on("close", hide);
    win.on("hide", hide);
    const reveal = () => { owner.hidden = false; admit(); };
    win.on("show", reveal);
    // macOS can reopen a hidden tray window with focus and no show event.
    const revealIfVisible = () => {
      if (win.isVisible() && !win.isMinimized()) reveal();
    };
    win.on("focus", revealIfVisible);
    win.on("restore", revealIfVisible);
  }

  shutdown(): void {
    this.closed = true;
    for (const owner of this.windows.values()) this.retire(owner);
    for (const [id, lease] of this.leases) void this.cancelLease(id, lease);
  }

  /** Only after the previous core has closed and its queued replies have settled. */
  async settle(): Promise<void> { await this.operations; }

  resumeAfterRestart(): void {
    this.leases.clear();
    this.closed = false;
    for (const owner of this.windows.values()) {
      if (owner.loaded && !owner.hidden) owner.generation = { active: true };
    }
  }

  invoke(event: IpcMainInvokeEvent, command: QrLoginCommand, args: unknown): Promise<unknown> {
    const generation = this.windows.get(event.sender)?.generation;
    const assertCurrent = () => {
      if (this.closed || !generation?.active || this.windows.get(event.sender)?.generation !== generation
        || !this.options.isTrustedIpcSender(event)) throw new QrLoginFailure("inactive_document", "This QR sign-in document is no longer active.");
    };
    try { assertCurrent(); } catch (error) { return Promise.reject(error); }
    // Reconciliation cannot mistake a pending begin response for an orphan.
    // Lifecycle cancellation remains immediate and never waits on this queue.
    const operation = this.operations.then(async () => {
      assertCurrent();
      const result = await this.run(command, args, generation!, assertCurrent);
      assertCurrent();
      return result;
    });
    this.operations = operation.catch(() => {});
    return operation;
  }

  private async run(command: QrLoginCommand, raw: unknown, generation: Generation, assertCurrent: () => void): Promise<unknown> {
    if (command === "begin_qr_login") return this.begin(raw, generation, assertCurrent);
    if (command === "list_qr_logins") {
      const snapshots = await this.reconcile();
      assertCurrent();
      return snapshots.flatMap((snapshot) => {
        const lease = this.leases.get(snapshot.attempt_id)!;
        if (lease.owner && lease.owner !== generation) return [];
        return [{ attempt_id: snapshot.attempt_id, progress: this.present(lease, snapshot.progress, generation) }];
      });
    }
    const args = record(raw);
    const id = attemptId(args.attemptId);
    const lease = this.leases.get(id);
    if (!lease || (lease.owner && lease.owner !== generation)) throw new Error("This QR sign-in attempt is not available to this document.");
    switch (command) {
      case "continue_qr_login":
        if (lease.owner !== generation || !lease.terminal) throw new Error("This QR sign-in cannot open an account from this document.");
        return this.call(command, { attemptId: id });
      case "qr_login_status": {
        if (!lease.owner) await this.cancelLease(id, lease);
        assertCurrent();
        const snapshot = progress(await this.call(command, { attemptId: id }));
        assertCurrent();
        lease.terminal = snapshot.stage === "finished";
        return this.present(lease, snapshot, generation);
      }
      case "submit_qr_login_code":
        if (lease.owner !== generation) throw new Error("This QR sign-in attempt has been cancelled.");
        if (typeof args.code !== "number" || !Number.isInteger(args.code) || args.code < 0 || args.code > 99) {
          throw new Error("Enter the two-digit check code shown on your other device.");
        }
        return this.call(command, { attemptId: id, code: args.code });
      case "cancel_qr_login":
        lease.owner = null;
        await this.call(command, { attemptId: id });
        return;
      case "release_qr_login":
        if (!lease.terminal || lease.reviewedBy !== generation) throw new Error("Review the completed QR sign-in result before releasing it.");
        await this.call(command, { attemptId: id });
        this.leases.delete(id);
        return;
    }
  }

  private async begin(raw: unknown, generation: Generation, assertCurrent: () => void): Promise<string> {
    const { rendezvousUrl } = record(raw);
    if (typeof rendezvousUrl !== "string") throw new Error("Invalid QR sign-in server.");
    const url = new URL(rendezvousUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("Invalid QR sign-in server.");
    await this.reconcile();
    assertCurrent();
    // Starting again also withdraws this document's authority over earlier codes.
    for (const [id, lease] of this.leases) {
      lease.owner = null;
      await this.cancelLease(id, lease);
      assertCurrent();
    }
    let id: string;
    try {
      id = attemptId(await this.call("begin_qr_login", { rendezvousUrl }));
    } catch (error) {
      // The sidecar may have retained a lease even if its reply was lost.
      await this.reconcile().catch(() => {});
      throw error;
    }
    const lease: Lease = { owner: generation.active && !this.closed ? generation : null, terminal: false, reviewedBy: null };
    this.leases.set(id, lease);
    if (!lease.owner) await this.cancelLease(id, lease);
    assertCurrent();
    return id;
  }

  private present(lease: Lease, snapshot: Progress, generation: Generation): Progress {
    if (snapshot.stage === "finished") {
      lease.reviewedBy = generation;
      return snapshot;
    }
    // New documents can review cleanup, but never recover abandoned QR authority.
    return lease.owner === generation ? snapshot : { stage: "cancelling" };
  }

  private async reconcile(): Promise<Snapshot[]> {
    const raw = await this.call("list_qr_logins", {});
    if (!Array.isArray(raw)) throw new QrLoginFailure("invalid_response", "Invalid QR sign-in response.");
    const snapshots = raw.map((value) => {
      try {
        const entry = record(value);
        return { attempt_id: attemptId(entry.attempt_id), progress: progress(entry.progress) };
      } catch {
        throw new QrLoginFailure("invalid_response", "Invalid QR sign-in response.");
      }
    });
    const ids = new Set(snapshots.map((snapshot) => snapshot.attempt_id));
    if (ids.size !== snapshots.length) throw new QrLoginFailure("invalid_response", "Invalid QR sign-in response.");
    for (const id of this.leases.keys()) if (!ids.has(id)) this.leases.delete(id);
    for (const snapshot of snapshots) {
      let lease = this.leases.get(snapshot.attempt_id);
      if (!lease) {
        lease = { owner: null, terminal: false, reviewedBy: null };
        this.leases.set(snapshot.attempt_id, lease);
      }
      lease.terminal = snapshot.progress.stage === "finished";
      if (!lease.owner) await this.cancelLease(snapshot.attempt_id, lease);
    }
    return snapshots;
  }

  private retire(owner: WindowOwner): void {
    const generation = owner.generation;
    if (!generation) return;
    generation.active = false;
    owner.generation = null;
    for (const [id, lease] of this.leases) {
      if (lease.reviewedBy === generation) lease.reviewedBy = null;
      if (lease.owner !== generation) continue;
      lease.owner = null;
      void this.cancelLease(id, lease);
    }
  }

  private async cancelLease(id: string, lease: Lease): Promise<void> {
    // Terminal history is retained, but its account continuation must also be revoked.
    lease.owner = null;
    // A failed request never releases the lease. Status/list retry cancellation.
    await this.call("cancel_qr_login", { attemptId: id }).catch(() => {});
  }

  private async call(command: QrLoginCommand, args: unknown): Promise<unknown> {
    try { return await this.options.invoke(command, args); }
    catch { throw new QrLoginFailure("sidecar_unavailable", "Unable to update QR sign-in. Please try again."); }
  }
}
