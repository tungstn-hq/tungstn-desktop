import type { BrowserWindow } from "electron";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { WindowInteraction } from "./window-interaction";

it("requires a focused window and real input, and cancels native recording on blur", async () => {
  let focused = false;
  const win = Object.assign(new EventEmitter(), {
    webContents: new EventEmitter(), isVisible: () => true,
    isMinimized: () => false, isDestroyed: () => false, isFocused: () => focused,
  });
  const guard = new WindowInteraction();
  guard.attach(win as unknown as BrowserWindow, () => {});
  const start = vi.fn(() => new Promise(() => {}));
  const stop = vi.fn(async () => {});
  win.webContents.emit("before-input-event", {}, { type: "keyDown" });
  await expect(guard.record(start, stop)).rejects.toThrow();
  focused = true;
  await expect(guard.record(start, stop)).rejects.toThrow();
  win.webContents.emit("before-mouse-event", {}, { type: "mouseDown" });
  const recording = guard.record(start, stop);
  await expect(guard.record(start, stop)).rejects.toThrow();
  focused = false;
  win.emit("blur");
  await expect(recording).resolves.toBeNull();
  expect(start).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledOnce();
});
