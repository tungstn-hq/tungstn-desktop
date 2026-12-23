import { EventEmitter } from "node:events";
import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { QrLoginService, type QrLoginCommand } from "./qr-login";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const QR = { stage: "showing_qr", bytes: [0, 255, 42] };
const FINISHED = {
  stage: "finished", outcome: {
    result: { Ok: { SsoCleanupFailed: { client_id: null } } },
    local_cleanup_pending: true, sync_started: false,
  },
};
const ID = "00000000-0000-4000-8000-000000000001";

function fixture() {
  const attempts = new Map<string, unknown>();
  let sequence = 0;
  const hooks = {
    beginReply: null as Promise<unknown> | null,
    statusReply: null as Promise<unknown> | null,
    continuationReply: null as Promise<unknown> | null,
    cancelFails: false,
    releaseFails: false,
  };
  const invoke = vi.fn(async (command: string, raw: unknown): Promise<unknown> => {
    const args = raw as { attemptId: string; code: number };
    switch (command) {
      case "begin_qr_login": {
        const id = `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;
        attempts.set(id, QR);
        return hooks.beginReply ?? id;
      }
      case "list_qr_logins":
        return [...attempts].map(([attempt_id, progress]) => ({ attempt_id, progress }));
      case "qr_login_status": return hooks.statusReply ?? attempts.get(args.attemptId);
      case "continue_qr_login": return hooks.continuationReply ?? { status: "current", client_id: "account", newly_signed_in: true };
      case "cancel_qr_login":
        if (hooks.cancelFails) throw new Error("Unavailable");
        if ((attempts.get(args.attemptId) as { stage: string })?.stage !== "finished") {
          attempts.set(args.attemptId, { stage: "cancelling" });
        }
        return;
      case "release_qr_login":
        if (hooks.releaseFails) throw new Error("Unavailable");
        attempts.delete(args.attemptId);
        return;
      case "submit_qr_login_code": return;
      default: throw new Error("Unexpected test command");
    }
  });
  const trusted = vi.fn(() => true);
  const service = new QrLoginService({ invoke, isTrustedIpcSender: trusted });
  const contents = new EventEmitter();
  const window = Object.assign(new EventEmitter(), { webContents: contents, isVisible: vi.fn(() => true), isMinimized: vi.fn(() => false) });
  const event = { sender: contents as WebContents } as IpcMainInvokeEvent;
  service.attachWindow(window as unknown as BrowserWindow);
  contents.emit("dom-ready");
  const call = (command: QrLoginCommand, args: unknown = {}) => service.invoke(event, command, args);
  const begin = () => call("begin_qr_login", { rendezvousUrl: "https://relay.example.org" });
  const reload = () => {
    contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    contents.emit("dom-ready");
  };
  return { service, contents, window, event, invoke, trusted, attempts, hooks, call, begin, reload };
}

describe("native QR document ownership", () => {
  it("readmits a visible focused tray window without restoring its old lease", async () => {
    const f = fixture();
    await f.begin();
    f.window.emit("close");
    f.window.emit("blur");
    f.window.isVisible.mockReturnValue(false);
    f.window.emit("focus");
    await expect(f.call("list_qr_logins")).rejects.toThrow("document");
    f.window.emit("blur");
    f.window.isVisible.mockReturnValue(true);
    f.window.isMinimized.mockReturnValue(true);
    f.window.emit("focus");
    await expect(f.call("list_qr_logins")).rejects.toThrow("document");
    f.window.isMinimized.mockReturnValue(false);
    f.window.emit("focus");
    expect(await f.call("list_qr_logins")).toEqual([{ attempt_id: ID, progress: { stage: "cancelling" } }]);
    await expect(f.call("continue_qr_login", { attemptId: ID })).rejects.toThrow("cannot open");
  });

  it("allows continuation only for a terminal attempt in its owning document", async () => {
    const f = fixture();
    await f.begin();
    await expect(f.call("continue_qr_login", { attemptId: ID })).rejects.toThrow("cannot open");
    f.attempts.set(ID, FINISHED);
    await f.call("qr_login_status", { attemptId: ID });
    expect(await f.call("continue_qr_login", { attemptId: ID })).toEqual({ status: "current", client_id: "account", newly_signed_in: true });
    f.reload();
    await f.call("list_qr_logins");
    await expect(f.call("continue_qr_login", { attemptId: ID })).rejects.toThrow("cannot open");
    expect(f.invoke.mock.calls.filter(([command]) => command === "continue_qr_login")).toHaveLength(1);
    expect(f.invoke).toHaveBeenCalledWith("cancel_qr_login", { attemptId: ID });
  });

  it.each(["reload", "hide", "cancel", "release"])("withdraws terminal continuation on %s", async (action) => {
    const f = fixture();
    await f.begin();
    f.attempts.set(ID, FINISHED);
    await f.call("qr_login_status", { attemptId: ID });
    if (action === "reload") f.reload();
    else if (action === "hide") { f.window.emit("hide"); f.window.emit("show"); }
    else await f.call(action === "cancel" ? "cancel_qr_login" : "release_qr_login", { attemptId: ID });
    await expect(f.call("continue_qr_login", { attemptId: ID })).rejects.toThrow();
    expect(f.invoke.mock.calls.some(([command]) => command === "continue_qr_login")).toBe(false);
  });

  it("rejects a delayed continuation reply after the document reloads", async () => {
    const f = fixture();
    await f.begin();
    f.attempts.set(ID, FINISHED);
    await f.call("qr_login_status", { attemptId: ID });
    const reply = deferred<unknown>();
    f.hooks.continuationReply = reply.promise;
    const pending = expect(f.call("continue_qr_login", { attemptId: ID })).rejects.toThrow("document");
    await vi.waitFor(() => expect(f.invoke).toHaveBeenCalledWith("continue_qr_login", { attemptId: ID }));
    f.reload();
    reply.resolve({ status: "current", client_id: "account", newly_signed_in: true });
    await pending;
  });

  it("preserves byte-mode progress and submits a numeric code only for its owner", async () => {
    const f = fixture();
    expect(await f.begin()).toBe(ID);
    expect(await f.call("qr_login_status", { attemptId: ID })).toEqual(QR);
    await f.call("submit_qr_login_code", { attemptId: ID, code: 0 });
    expect(f.invoke).toHaveBeenCalledWith("submit_qr_login_code", { attemptId: ID, code: 0 });
    const other = { sender: new EventEmitter() } as unknown as IpcMainInvokeEvent;
    await expect(f.service.invoke(other, "submit_qr_login_code", { attemptId: ID, code: 1 })).rejects.toThrow("document");
    f.trusted.mockReturnValue(false);
    await expect(f.call("qr_login_status", { attemptId: ID })).rejects.toThrow("document");
  });

  it.each(["00", "pasted-private-payload", -1, 100, 1.5, null])("rejects malformed check code %s before forwarding", async (code) => {
    const f = fixture();
    await f.begin();
    await expect(f.call("submit_qr_login_code", { attemptId: ID, code })).rejects.toThrow("two-digit");
    expect(f.invoke.mock.calls.some(([command]) => command === "submit_qr_login_code")).toBe(false);
  });

  it("cancels a late begin reply after reload and lets the new document review cleanup only", async () => {
    const f = fixture();
    const reply = deferred<string>();
    f.hooks.beginReply = reply.promise;
    const pending = expect(f.begin()).rejects.toThrow("document");
    await vi.waitFor(() => expect(f.attempts.has(ID)).toBe(true));
    f.reload();
    reply.resolve(ID);
    await pending;
    expect(f.invoke).toHaveBeenCalledWith("cancel_qr_login", { attemptId: ID });
    expect(await f.call("list_qr_logins")).toEqual([{ attempt_id: ID, progress: { stage: "cancelling" } }]);
    await expect(f.call("submit_qr_login_code", { attemptId: ID, code: 42 })).rejects.toThrow("cancelled");
  });

  it("rejects in-flight payloads and queued code input when navigation retires the document", async () => {
    const f = fixture();
    await f.begin();
    const reply = deferred<unknown>();
    f.hooks.statusReply = reply.promise;
    const status = expect(f.call("qr_login_status", { attemptId: ID })).rejects.toThrow("document");
    await vi.waitFor(() => expect(f.invoke).toHaveBeenCalledWith("qr_login_status", { attemptId: ID }));
    const submit = expect(f.call("submit_qr_login_code", { attemptId: ID, code: 42 })).rejects.toThrow("document");
    f.reload();
    reply.resolve(QR);
    await Promise.all([status, submit]);
    expect(f.invoke.mock.calls.some(([command]) => command === "submit_qr_login_code")).toBe(false);
  });

  it.each(["close", "hide"])("cancels on %s even when WebContents survives", async (event) => {
    const f = fixture();
    await f.begin();
    f.window.emit(event);
    expect(f.invoke).toHaveBeenCalledWith("cancel_qr_login", { attemptId: ID });
    await expect(f.call("list_qr_logins")).rejects.toThrow("document");
    f.window.emit("show");
    await expect(f.call("submit_qr_login_code", { attemptId: ID, code: 42 })).rejects.toThrow("cancelled");
  });

  it.each(["render-process-gone", "destroyed"])("withdraws authority on %s", async (event) => {
    const f = fixture();
    await f.begin();
    f.contents.emit(event);
    expect(f.invoke).toHaveBeenCalledWith("cancel_qr_login", { attemptId: ID });
    await expect(f.call("qr_login_status", { attemptId: ID })).rejects.toThrow("document");
  });

  it("ignores subframe and same-document navigation, but blocks new work between documents", async () => {
    const f = fixture();
    await f.begin();
    f.contents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
    f.contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    expect(await f.call("qr_login_status", { attemptId: ID })).toEqual(QR);
    f.contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    await expect(f.begin()).rejects.toThrow("document");
  });

  it("recovers a lost begin reply by cancelling the unknown node lease", async () => {
    const f = fixture();
    const reply = deferred<string>();
    f.hooks.beginReply = reply.promise;
    const pending = expect(f.begin()).rejects.toThrow("Unable to update");
    await vi.waitFor(() => expect(f.attempts.has(ID)).toBe(true));
    reply.reject(new Error("Response lost"));
    await pending;
    expect(f.invoke).toHaveBeenCalledWith("cancel_qr_login", { attemptId: ID });
    expect(await f.call("qr_login_status", { attemptId: ID })).toEqual({ stage: "cancelling" });
  });

  it("recovers an undelivered renderer response without cancelling the current document's attempt", async () => {
    const f = fixture();
    const reply = deferred<string>();
    f.hooks.beginReply = reply.promise;
    const pending = f.begin();
    await vi.waitFor(() => expect(f.attempts.has(ID)).toBe(true));
    const listing = f.call("list_qr_logins");
    reply.resolve(ID);
    await pending;
    expect(await listing).toEqual([{ attempt_id: ID, progress: QR }]);
    expect(f.invoke.mock.calls.some(([command]) => command === "cancel_qr_login")).toBe(false);
  });

  it("masks orphan payloads while cancellation fails, retries it, and retains terminal failures until review and release", async () => {
    const f = fixture();
    f.attempts.set(ID, QR);
    f.hooks.cancelFails = true;
    expect(await f.call("list_qr_logins")).toEqual([{ attempt_id: ID, progress: { stage: "cancelling" } }]);
    expect(await f.call("qr_login_status", { attemptId: ID })).toEqual({ stage: "cancelling" });
    await expect(f.call("release_qr_login", { attemptId: ID })).rejects.toThrow("Review");
    f.hooks.cancelFails = false;
    await f.call("list_qr_logins");
    expect(f.attempts.get(ID)).toEqual({ stage: "cancelling" });
    f.attempts.set(ID, FINISHED);
    expect(await f.call("qr_login_status", { attemptId: ID })).toEqual(FINISHED);
    f.reload();
    await expect(f.call("release_qr_login", { attemptId: ID })).rejects.toThrow("Review");
    expect(await f.call("list_qr_logins")).toEqual([{ attempt_id: ID, progress: FINISHED }]);
    f.hooks.releaseFails = true;
    await expect(f.call("release_qr_login", { attemptId: ID })).rejects.toThrow("Unable to update");
    expect(f.attempts.has(ID)).toBe(true);
    f.hooks.releaseFails = false;
    await f.call("release_qr_login", { attemptId: ID });
    expect(await f.call("list_qr_logins")).toEqual([]);
  });

  it("cancels replaced attempts without automatically releasing their outcome", async () => {
    const f = fixture();
    await f.begin();
    const next = await f.begin();
    expect(next).not.toBe(ID);
    expect(f.attempts.has(ID)).toBe(true);
    await expect(f.call("submit_qr_login_code", { attemptId: ID, code: 42 })).rejects.toThrow("cancelled");
    expect(f.invoke.mock.calls.some(([command]) => command === "release_qr_login")).toBe(false);
  });

  it("keeps unknown progress conservative and never releases it as a completed result", async () => {
    const f = fixture();
    await f.begin();
    f.attempts.set(ID, { stage: "future_stage", bytes: [42] });
    expect(await f.call("qr_login_status", { attemptId: ID })).toEqual({ stage: "unknown" });
    await expect(f.call("release_qr_login", { attemptId: ID })).rejects.toThrow("Review");
  });

  it("closes admission during shutdown, including a late begin reply", async () => {
    const f = fixture();
    const reply = deferred<string>();
    f.hooks.beginReply = reply.promise;
    const pending = expect(f.begin()).rejects.toThrow("document");
    await vi.waitFor(() => expect(f.attempts.has(ID)).toBe(true));
    f.service.shutdown();
    reply.resolve(ID);
    await pending;
    expect(f.invoke).toHaveBeenCalledWith("cancel_qr_login", { attemptId: ID });
    await expect(f.begin()).rejects.toThrow("document");
  });

  it("resumes with fresh document authority after the old core and queued replies settle", async () => {
    const f = fixture();
    await f.begin();
    f.service.shutdown();
    await f.service.settle();
    f.attempts.clear();
    f.service.resumeAfterRestart();
    await expect(f.call("qr_login_status", { attemptId: ID })).rejects.toThrow("not available");
    const next = await f.begin();
    expect(next).not.toBe(ID);
    expect(await f.call("qr_login_status", { attemptId: next })).toEqual(QR);
  });
});
