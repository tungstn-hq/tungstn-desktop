import { beforeEach, expect, it, vi } from "vitest";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import type { DesktopUpdates } from "./desktop-updates";
const ports = vi.hoisted(() => ({ handle: vi.fn(), on: vi.fn(), dialog: vi.fn() }));
vi.mock("electron", () => ({ ipcMain: { handle: ports.handle, on: ports.on }, dialog: { showMessageBox: ports.dialog } }));
vi.mock("./native-i18n", () => ({ nativeI18n: { t: (_: string, options: { defaultValue: string }) => options.defaultValue } }));
import { registerDesktopUpdateIpc } from "./desktop-update-ipc";

beforeEach(() => vi.clearAllMocks());
it("accepts only known modes from the trusted frame and propagates save failures", async () => {
  const setMode = vi.fn().mockResolvedValue(undefined);
  const trusted = {} as IpcMainInvokeEvent;
  registerDesktopUpdateIpc({ setMode } as unknown as DesktopUpdates, event => event === trusted,
    () => null, () => false, async () => {});
  const change = ports.handle.mock.calls.find(args => args[0] === "update-set-mode")![1];
  expect(() => change({}, "manual")).toThrow("Blocked");
  for (const value of [null, { mode: "manual" }, "off"]) expect(() => change(trusted, value)).toThrow("Invalid");
  expect(setMode).not.toHaveBeenCalled();
  for (const mode of ["automatic", "download-only", "manual"]) await change(trusted, mode);
  expect(setMode.mock.calls).toEqual([["automatic"], ["download-only"], ["manual"]]);
  setMode.mockRejectedValueOnce(new Error("save failed"));
  await expect(change(trusted, "automatic")).rejects.toThrow("save failed");
});

function setup(transfers = false) {
  const restart = vi.fn(async () => {});
  const trusted = {} as IpcMainInvokeEvent;
  registerDesktopUpdateIpc({ status: { phase: "ready" } } as DesktopUpdates, event => event === trusted,
    () => ({ isDestroyed: () => false }) as BrowserWindow, () => transfers, restart);
  const invoke = ports.handle.mock.calls.find(args => args[0] === "update-restart")![1];
  return { trusted, invoke, restart };
}
it("permits one idle restart only from the trusted main frame", async () => {
  const { trusted, invoke, restart } = setup();
  const idle = { call: false, share: false, transfer: false };
  expect(() => invoke({}, idle)).toThrow();
  await Promise.all([invoke(trusted, idle), invoke(trusted, idle)]);
  expect(restart).toHaveBeenCalledOnce();
  expect(ports.dialog).not.toHaveBeenCalled();
});
it("lists call, share and native transfer interruptions and respects Keep working", async () => {
  const { trusted, invoke, restart } = setup(true);
  ports.dialog.mockResolvedValue({ response: 0 });
  await invoke(trusted, { call: true, share: true, transfer: false });
  expect(ports.dialog.mock.calls[0][1].detail).toMatch(/call.*Screen sharing.*transfers/);
  expect(restart).not.toHaveBeenCalled();
});
