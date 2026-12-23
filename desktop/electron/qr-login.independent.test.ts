import { EventEmitter } from "node:events";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { expect, it, vi } from "vitest";
import { QrLoginService, type QrLoginCommand } from "./qr-login";

const ID = "00000000-0000-4000-8000-000000000001";
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function fixture() {
  let snapshot: unknown = { stage: "confirm_code", url: "https://oauth.example/private" };
  let exists = false;
  const hooks = { list: null as Promise<unknown> | null, failCancel: false };
  const invoke = vi.fn(async (command: string) => {
    if (command === "begin_qr_login") { exists = true; return ID; }
    if (command === "list_qr_logins") return hooks.list ?? (exists ? [{ attempt_id: ID, progress: snapshot }] : []);
    if (command === "qr_login_status") return snapshot;
    if (command === "cancel_qr_login") {
      if (hooks.failCancel) throw new Error("private-oauth-diagnostic");
      snapshot = { stage: "cancelling" };
      return;
    }
    throw new Error("Unexpected test command");
  });
  const service = new QrLoginService({ invoke, isTrustedIpcSender: () => true });
  const attach = () => {
    const contents = new EventEmitter();
    const window = Object.assign(new EventEmitter(), { webContents: contents });
    service.attachWindow(window as unknown as BrowserWindow);
    const event = { sender: contents } as unknown as IpcMainInvokeEvent;
    const call = (command: QrLoginCommand, args: unknown = {}) => service.invoke(event, command, args);
    const ready = () => contents.emit("dom-ready");
    const reload = () => { contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false }); ready(); };
    return { contents, window, ready, reload, call, begin: () => call("begin_qr_login", { rendezvousUrl: "https://relay.example" }) };
  };
  const owner = attach(); owner.ready();
  return { service, invoke, hooks, attach, ...owner };
}

it.each([
  { stage: "showing_qr", bytes: [12, 34, 56] },
  { stage: "confirm_code", url: "https://oauth.example/private" },
])("rejects a delayed list snapshot on reload and masks it for the successor: $stage", async (progress) => {
  const f = fixture(); await f.begin();
  const pending = deferred<unknown>(); f.hooks.list = pending.promise;
  const result = expect(f.call("list_qr_logins")).rejects.toThrow("document");
  await vi.waitFor(() => expect(f.invoke.mock.calls.filter(([command]) => command === "list_qr_logins")).toHaveLength(2));
  f.hooks.failCancel = true;
  f.reload();
  pending.resolve([{ attempt_id: ID, progress }]);
  await result;
  expect(await f.call("list_qr_logins")).toEqual([{ attempt_id: ID, progress: { stage: "cancelling" } }]);
  await expect(f.call("submit_qr_login_code", { attemptId: ID, code: 42 })).rejects.toThrow("cancelled");
});

it("withholds attempt access from another attached trusted WebContents", async () => {
  const f = fixture(); await f.begin();
  const other = f.attach(); other.ready();
  expect(await other.call("list_qr_logins")).toEqual([]);
  for (const command of ["qr_login_status", "submit_qr_login_code", "cancel_qr_login", "release_qr_login"] as const) {
    await expect(other.call(command, { attemptId: ID, code: 42 })).rejects.toThrow("not available");
  }
  expect(await f.call("qr_login_status", { attemptId: ID })).toHaveProperty("stage", "confirm_code");
});

it("failed explicit cancellation revokes code authority and retries without exposing progress", async () => {
  const f = fixture(); await f.begin(); f.hooks.failCancel = true;
  await expect(f.call("cancel_qr_login", { attemptId: ID })).rejects.toThrow("Unable to update");
  await expect(f.call("submit_qr_login_code", { attemptId: ID, code: 42 })).rejects.toThrow("cancelled");
  expect(await f.call("qr_login_status", { attemptId: ID })).toEqual({ stage: "cancelling" });
  expect(f.invoke.mock.calls.filter(([command]) => command === "cancel_qr_login")).toHaveLength(2);
  expect(f.invoke.mock.calls.filter(([command]) => command === "submit_qr_login_code")).toHaveLength(0);
});

it("does not reopen admission when a hidden window receives dom-ready", async () => {
  const f = fixture(); await f.begin(); f.window.emit("hide"); f.reload();
  await expect(f.begin()).rejects.toThrow("document");
  f.window.emit("show");
  await expect(f.call("submit_qr_login_code", { attemptId: ID, code: 42 })).rejects.toThrow("cancelled");
});

it("rejects malformed rendezvous destinations before core admission", async () => {
  const f = fixture();
  for (const rendezvousUrl of [null, 42, "private-code", "http://relay.example", "https://user:pass@relay.example", "https://relay.example/#private-code"]) {
    await expect(f.call("begin_qr_login", { rendezvousUrl })).rejects.toThrow();
  }
  expect(f.invoke).not.toHaveBeenCalled();
});
