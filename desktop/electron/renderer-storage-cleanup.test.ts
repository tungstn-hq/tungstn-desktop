import { expect, it, vi } from "vitest";
import { registerRendererStartupIpc } from "./renderer-startup-ipc";

const { on } = vi.hoisted(() => ({ on: vi.fn() }));
vi.mock("electron", () => ({ ipcMain: { on } }));

it("flushes scoped removals and waits for the last account's origin storage and third-party storage to clear", async () => {
  on.mockReset();
  const trusted = vi.fn(() => true);
  const onClearAllStorage = vi.fn<() => Promise<void>>();
  const finish = registerRendererStartupIpc({
    isTrustedIpcSender: trusted,
    onClearAllStorage,
    onRendererReady: vi.fn(),
    onRendererFatal: vi.fn(),
  });
  const storage = { flushStorageData: vi.fn(), clearStorageData: vi.fn() };
  const origin = "https://fixture.example";
  const event = { sender: { session: storage }, senderFrame: { origin } };
  const flush = on.mock.calls.find(([channel]) => channel === "renderer-storage-flush")![1];
  flush(event, false);
  await finish();
  expect(storage.flushStorageData).toHaveBeenCalledOnce();
  expect(storage.clearStorageData).not.toHaveBeenCalled();
  expect(onClearAllStorage).not.toHaveBeenCalled();

  let releaseOrigin!: () => void;
  let releaseThirdParty!: () => void;
  storage.clearStorageData.mockReturnValue(new Promise<void>(done => { releaseOrigin = done; }));
  onClearAllStorage.mockReturnValue(new Promise<void>(done => { releaseThirdParty = done; }));
  flush(event, true);
  const resumed = vi.fn();
  const finished = finish().then(resumed);
  await Promise.resolve();
  expect(storage.clearStorageData).toHaveBeenCalledExactlyOnceWith({ origin, storages: ["localstorage"] });
  expect(onClearAllStorage).not.toHaveBeenCalled();
  expect(resumed).not.toHaveBeenCalled();
  releaseOrigin();
  await vi.waitFor(() => expect(onClearAllStorage).toHaveBeenCalledOnce());
  expect(resumed).not.toHaveBeenCalled();
  releaseThirdParty();
  await finished;
  expect(resumed).toHaveBeenCalledOnce();

  // Failure in either step is logged and does not block subsequent cleanup or reject finish().
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  storage.clearStorageData.mockRejectedValueOnce(new Error("origin cleanup failed"));
  onClearAllStorage.mockRejectedValueOnce(new Error("third-party cleanup failed"));
  flush(event, true);
  await expect(finish()).resolves.toBeUndefined();
  expect(onClearAllStorage).toHaveBeenCalledTimes(2);
  expect(warnSpy).toHaveBeenCalledTimes(2);
  warnSpy.mockRestore();

  trusted.mockReturnValue(false);
  expect(() => flush(event, true)).toThrow("untrusted sender");
  expect(storage.clearStorageData).toHaveBeenCalledTimes(2);
  expect(onClearAllStorage).toHaveBeenCalledTimes(2);
});
