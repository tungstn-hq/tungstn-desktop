import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  handle: vi.fn(), save: vi.fn(), write: vi.fn(),
  appOn: vi.fn(),
}));
vi.mock("node:fs/promises", () => ({ writeFile: native.write }));
vi.mock("electron", () => ({
  app: { on: native.appOn },
  dialog: { showSaveDialog: native.save }, ipcMain: { handle: native.handle },
}));

import { registerEmergencyKitIpc } from "./emergency-kit";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("native emergency kit export", () => {
  let trusted: boolean;
  let event: { sender: EventEmitter & { id: number } };
  const request = { operationId: "operation-1", title: "Emergency kit", content: "SYNTHETIC KEY\n@tést:example.org\n" };
  function invoke(channel: string, value: unknown): Promise<{ status: string }> {
    const handler = native.handle.mock.calls.find(([name]) => name === channel)![1];
    return Promise.resolve(handler(event, value));
  }
  beforeEach(() => {
    vi.resetAllMocks();
    trusted = true;
    event = { sender: Object.assign(new EventEmitter(), { id: 10 }) };
    native.save.mockResolvedValue({ canceled: false, filePath: "/selected/kit.txt" });
    native.write.mockResolvedValue(undefined);
    registerEmergencyKitIpc({
      isTrustedIpcSender: () => trusted,
      getMainWindow: () => ({ isDestroyed: () => false }) as never,
    });
  });

  it("writes UTF-8 only to the user-selected destination with private creation permissions", async () => {
    expect(await invoke("emergency-kit-export", request)).toEqual({ status: "completed" });
    expect(native.save.mock.calls[0]![1].defaultPath).toBe("tungstn-emergency-kit.txt");
    expect(native.write).toHaveBeenCalledExactlyOnceWith("/selected/kit.txt", request.content, { encoding: "utf8", mode: 0o600 });
    expect(event.sender.listenerCount("destroyed")).toBe(0);
  });

  it("rejects untrusted and invalid requests before native operations", async () => {
    trusted = false;
    expect(await invoke("emergency-kit-export", request)).toEqual({ status: "failed" });
    trusted = true;
    expect(await invoke("emergency-kit-export", { ...request, content: {} })).toEqual({ status: "failed" });
    expect(native.save).not.toHaveBeenCalled();
    expect(native.write).not.toHaveBeenCalled();
  });

  it("reports cancelled selection without writing and sanitizes write errors", async () => {
    native.save.mockResolvedValueOnce({ canceled: true });
    expect(await invoke("emergency-kit-export", request)).toEqual({ status: "cancelled" });
    expect(native.write).not.toHaveBeenCalled();
    native.write.mockRejectedValueOnce(new Error(request.content));
    expect(await invoke("emergency-kit-export", request)).toEqual({ status: "failed" });
    expect(await invoke("emergency-kit-export", request)).toEqual({ status: "completed" });
  });

  it.each(["cancel", "navigate", "destroy", "untrusted", "quit"])("does not write after %s while native selection is pending", async (reason) => {
    const selected = deferred<{ canceled: boolean; filePath: string }>();
    native.save.mockReturnValueOnce(selected.promise);
    const pending = invoke("emergency-kit-export", request);
    if (reason === "cancel") await invoke("emergency-kit-cancel", request.operationId);
    if (reason === "navigate") event.sender.emit("did-start-navigation", {}, "app", false, true);
    if (reason === "destroy") event.sender.emit("destroyed");
    if (reason === "untrusted") trusted = false;
    if (reason === "quit") native.appOn.mock.calls[0]![1]();
    selected.resolve({ canceled: false, filePath: "/selected/kit.txt" });
    expect(await pending).toEqual({ status: "cancelled" });
    expect(native.write).not.toHaveBeenCalled();
  });

  it("rejects concurrent exports and ignores another operation's cancellation", async () => {
    const selected = deferred<{ canceled: boolean; filePath: string }>();
    native.save.mockReturnValueOnce(selected.promise);
    const pending = invoke("emergency-kit-export", request);
    expect(await invoke("emergency-kit-export", { ...request, operationId: "other" })).toEqual({ status: "failed" });
    await invoke("emergency-kit-cancel", "old-operation");
    selected.resolve({ canceled: false, filePath: "/selected/kit.txt" });
    expect(await pending).toEqual({ status: "completed" });
  });
});
