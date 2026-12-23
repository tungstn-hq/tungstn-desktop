import type { BrowserWindow } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SidecarStopResult } from "./sidecar-shutdown";

const mocks = vi.hoisted(() => ({ showMessageBox: vi.fn(), t: vi.fn((_key: string, value: { defaultValue: string }) => value.defaultValue) }));
vi.mock("electron", () => ({ dialog: { showMessageBox: mocks.showMessageBox } }));
vi.mock("./native-i18n", () => ({ nativeI18n: { t: mocks.t } }));
import { SidecarShutdownDialogs } from "./sidecar-shutdown-dialogs";

const CLEAN: SidecarStopResult = { report: { version: 1, qr_drain_complete: true, remote_cleanup_failed: false, local_cleanup_pending: false }, forced: false };
const parent = { isDestroyed: () => false } as BrowserWindow;
beforeEach(() => { vi.clearAllMocks(); mocks.showMessageBox.mockResolvedValue({ response: 0 }); });

describe("native shutdown explanations", () => {
  it("parents the delayed prompt and makes waiting the default and cancellation action", async () => {
    const dialogs = new SidecarShutdownDialogs(() => parent);
    const controller = new AbortController();
    expect(await dialogs.waitOrForce("quit", controller.signal)).toBe("wait");
    expect(mocks.showMessageBox).toHaveBeenCalledWith(parent, expect.objectContaining({
      signal: controller.signal, defaultId: 0, cancelId: 0,
      buttons: ["Keep waiting", "Stop without finishing cleanup"],
      detail: expect.stringContaining("may leave a session active"),
    }));
    mocks.showMessageBox.mockResolvedValueOnce({ response: 1 });
    expect(await dialogs.waitOrForce("restart", controller.signal)).toBe("force");
    expect(mocks.showMessageBox.mock.calls.at(-1)?.[1].message).toContain("restarting");
  });

  it("cannot authorize a force stop after close aborts the prompt", async () => {
    const controller = new AbortController();
    mocks.showMessageBox.mockImplementation(async () => { controller.abort(); return { response: 1 }; });
    const dialogs = new SidecarShutdownDialogs(() => parent);
    expect(await dialogs.waitOrForce("quit", controller.signal)).toBe("wait");
  });

  it.each([null, { isDestroyed: () => true } as BrowserWindow])("keeps waiting without an abortable live parent", async (window) => {
    const dialogs = new SidecarShutdownDialogs(() => window);
    expect(await dialogs.waitOrForce("quit", new AbortController().signal)).toBe("wait");
    expect(mocks.showMessageBox).not.toHaveBeenCalled();
  });

  it("skips review for a confirmed clean drain", async () => {
    await new SidecarShutdownDialogs(() => parent).review(CLEAN);
    expect(mocks.showMessageBox).not.toHaveBeenCalled();
  });

  it.each([
    { report: null, forced: false },
    { ...CLEAN, forced: true },
    { ...CLEAN, report: { ...CLEAN.report!, qr_drain_complete: false } },
  ])("explains unknown cleanup without promising revocation: %j", async (result) => {
    await new SidecarShutdownDialogs(() => parent).review(result);
    expect(mocks.showMessageBox).toHaveBeenCalledWith(parent, expect.objectContaining({
      detail: expect.stringContaining("could not confirm"), buttons: ["I understand"],
    }));
    expect(mocks.showMessageBox.mock.calls[0][1].detail).toContain("another signed-in device");
  });

  it.each([
    [true, false, "account", "next time"],
    [false, true, "next time", "another signed-in device"],
    [true, true, "next time", "synthetic-private-token"],
  ])("reports remote (%s) and local (%s) outcomes independently", async (remote, local, included, absent) => {
    const result = { report: { ...CLEAN.report!, remote_cleanup_failed: remote, local_cleanup_pending: local }, forced: false };
    await new SidecarShutdownDialogs(() => null).review(result);
    const options = mocks.showMessageBox.mock.calls[0][0];
    expect(options.detail).toContain(included);
    expect(options.detail).not.toContain(absent);
    expect(options.detail).not.toContain("retry revocation");
  });
});
