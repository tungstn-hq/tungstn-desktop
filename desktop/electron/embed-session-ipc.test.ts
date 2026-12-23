import type { IpcMainInvokeEvent } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerEmbedSessionIpc } from "./embed-session-ipc";

const { handle } = vi.hoisted(() => ({ handle: vi.fn() }));
vi.mock("electron", () => ({ ipcMain: { handle } }));

describe("registerEmbedSessionIpc", () => {
  beforeEach(() => {
    handle.mockReset();
  });

  it("validates sender and options, clears preview cache and third-party storage on account switch, and preserves cache on idle clear", async () => {
    const trusted = vi.fn(() => true);
    const onClearPreviewCache = vi.fn();
    const clearThirdPartyStorage = vi.fn(async () => {});
    const flush = registerEmbedSessionIpc({
      isTrustedIpcSender: trusted,
      onClearPreviewCache,
      clearThirdPartyStorage,
    });

    const listener = handle.mock.calls.find(([channel]) => channel === "embed-session-clear")?.[1] as
      | ((event: IpcMainInvokeEvent, rawOptions?: unknown) => Promise<void>)
      | undefined;
    expect(listener).toBeTypeOf("function");

    const event = {} as IpcMainInvokeEvent;

    // Default (undefined) clears both preview cache and third-party storage.
    await listener!(event, undefined);
    expect(onClearPreviewCache).toHaveBeenCalledTimes(1);
    expect(clearThirdPartyStorage).toHaveBeenCalledTimes(1);

    // Explicit clearPreviewCache: false (idle embed unmount) clears only third-party storage.
    await listener!(event, { clearPreviewCache: false });
    expect(onClearPreviewCache).toHaveBeenCalledTimes(1);
    expect(clearThirdPartyStorage).toHaveBeenCalledTimes(2);

    // Explicit clearPreviewCache: true (account switch) clears both.
    await listener!(event, { clearPreviewCache: true });
    expect(onClearPreviewCache).toHaveBeenCalledTimes(2);
    expect(clearThirdPartyStorage).toHaveBeenCalledTimes(3);

    // Rejects invalid option shapes without invoking cleanup.
    for (const bad of [null, "yes", [], { clearPreviewCache: "no" }]) {
      await expect(listener!(event, bad)).rejects.toThrow("Invalid embed session clear options");
    }
    expect(onClearPreviewCache).toHaveBeenCalledTimes(2);
    expect(clearThirdPartyStorage).toHaveBeenCalledTimes(3);

    // Rejects untrusted senders before touching cache or storage.
    trusted.mockReturnValue(false);
    await expect(listener!(event, { clearPreviewCache: true })).rejects.toThrow("untrusted sender");
    expect(onClearPreviewCache).toHaveBeenCalledTimes(2);
    expect(clearThirdPartyStorage).toHaveBeenCalledTimes(3);

    // Failures are logged and do not poison subsequent cleanups or flush().
    trusted.mockReturnValue(true);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      clearThirdPartyStorage.mockRejectedValueOnce(new Error("storage busy"));
      await expect(listener!(event, { clearPreviewCache: false })).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalledOnce();
      await expect(flush()).resolves.toBeUndefined();

      await expect(listener!(event, { clearPreviewCache: false })).resolves.toBeUndefined();
      expect(clearThirdPartyStorage).toHaveBeenCalledTimes(5);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
