import type { BrowserWindow } from "electron";

/** Gesture evidence lives in main and expires when the app loses the foreground. */
export class WindowInteraction {
  private window: BrowserWindow | null = null;
  private gestureUntil = 0;
  private nextRecording = 0;
  private cancelRecording: (() => void) | null = null;

  attach(win: BrowserWindow, revokeShare: (blurOnly?: boolean) => void): void {
    this.window = win;
    const gesture = () => {
      if (this.focused()) this.gestureUntil = Date.now() + 5_000;
    };
    const revoke = (blurOnly = false) => {
      if (this.window !== win) return;
      this.gestureUntil = 0;
      this.cancelRecording?.();
      revokeShare(blurOnly);
    };
    win.webContents.on("before-mouse-event", (_event, mouse) => {
      if (mouse.type === "mouseDown") gesture();
    });
    win.webContents.on("before-input-event", (_event, input) => {
      if (input.type === "keyDown" && !input.isAutoRepeat) gesture();
    });
    win.on("blur", () => revoke(true));
    win.on("hide", () => revoke());
    win.on("minimize", () => revoke());
    win.on("close", () => revoke());
    win.webContents.on("did-start-navigation", details => {
      if (details.isMainFrame && !details.isSameDocument) revoke();
    });
    win.webContents.on("render-process-gone", () => revoke());
    win.webContents.once("destroyed", () => revoke());
  }

  focused(): boolean {
    const win = this.window;
    return !!win && !win.isDestroyed() && win.isVisible() && win.isFocused() && !win.isMinimized();
  }

  takeGesture(): boolean {
    const valid = this.focused() && this.gestureUntil > Date.now();
    this.gestureUntil = 0;
    return valid;
  }

  async record(start: () => Promise<unknown>, stop: () => Promise<unknown>): Promise<unknown> {
    if (this.cancelRecording || this.nextRecording > Date.now() || !this.takeGesture()) {
      throw new Error("Start recording from the focused shortcut settings window");
    }
    this.nextRecording = Date.now() + 1_000;
    let stopped: Promise<unknown> | undefined;
    const cancelled = new Promise<null>(resolve => {
      this.cancelRecording = () => {
        // Reload retires the native recording and restores the configured bindings.
        stopped ??= stop().catch(() => {});
        resolve(null);
      };
    });
    try {
      const result = await Promise.race([start(), cancelled]);
      return this.focused() && !stopped ? result : null;
    } finally {
      if (stopped) await stopped;
      this.cancelRecording = null;
    }
  }
}
