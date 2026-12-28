import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IpcMainInvokeEvent } from "electron";

interface SimpleEmitter {
  on(event: string, listener: (...args: unknown[]) => void): this;
  once(event: string, listener: (...args: unknown[]) => void): this;
  emit(event: string, ...args: unknown[]): boolean;
}

interface MockBrowserWindowState {
  destroyed: boolean;
  focused: boolean;
  minimized: boolean;
  visible: boolean;
  options: Record<string, unknown>;
  send: ReturnType<typeof vi.fn>;
  webContents: SimpleEmitter & {
    id: number;
    isDestroyed: () => boolean;
    getURL: () => string;
    send: ReturnType<typeof vi.fn>;
    setWindowOpenHandler: ReturnType<typeof vi.fn>;
    toggleDevTools: ReturnType<typeof vi.fn>;
    session: { webRequest: { onErrorOccurred: ReturnType<typeof vi.fn> } };
  };
}

const mockState = vi.hoisted(() => {
  class MiniEmitter {
    private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();

    on(event: string, listener: (...args: unknown[]) => void): this {
      let bucket = this.listeners.get(event);
      if (!bucket) {
        bucket = new Set();
        this.listeners.set(event, bucket);
      }
      bucket.add(listener);
      return this;
    }

    once(event: string, listener: (...args: unknown[]) => void): this {
      const wrapper = (...args: unknown[]) => {
        this.listeners.get(event)?.delete(wrapper);
        listener(...args);
      };
      return this.on(event, wrapper);
    }

    emit(event: string, ...args: unknown[]): boolean {
      const bucket = this.listeners.get(event);
      if (!bucket || bucket.size === 0) return false;
      for (const listener of [...bucket]) listener(...args);
      return true;
    }
  }

  const createdWindows: MockBrowserWindowState[] = [];
  const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipcListeners = new Map<string, (...args: unknown[]) => unknown>();

  class MockBrowserWindow extends MiniEmitter {
    visible = false;
    minimized = false;
    focused = false;
    destroyed = false;
    readonly options: Record<string, unknown>;
    readonly send = vi.fn();
    readonly webContents: MockBrowserWindowState["webContents"];

    constructor(options: Record<string, unknown>) {
      super();
      this.options = options;
      this.webContents = Object.assign(new MiniEmitter(), {
        id: createdWindows.length + 1,
        isDestroyed: () => this.destroyed,
        getURL: () => "app://tungstn/index.html",
        send: this.send,
        setWindowOpenHandler: vi.fn(),
        toggleDevTools: vi.fn(),
        session: { webRequest: { onErrorOccurred: vi.fn() } },
      });
      createdWindows.push(this);
    }

    isVisible(): boolean {
      return this.visible;
    }

    isMinimized(): boolean {
      return this.minimized;
    }

    isFocused(): boolean {
      return this.focused;
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }

    isMaximized(): boolean {
      return false;
    }

    show(): void {
      this.visible = true;
      this.emit("show");
    }

    hide(): void {
      this.visible = false;
      this.emit("hide");
    }

    focus(): void {
      this.focused = true;
      this.emit("focus");
    }

    minimize(): void {
      this.minimized = true;
      this.emit("minimize");
    }

    restore(): void {
      this.minimized = false;
      this.emit("restore");
    }

    maximize(): void {
      this.emit("maximize");
    }

    unmaximize(): void {
      this.emit("unmaximize");
    }

    loadURL(): Promise<void> {
      return Promise.resolve();
    }
  }

  return {
    MockBrowserWindow,
    createdWindows,
    ipcHandlers,
    ipcListeners,
    reset() {
      createdWindows.length = 0;
      ipcHandlers.clear();
      ipcListeners.clear();
    },
  };
});

vi.mock("electron", () => ({
  BrowserWindow: mockState.MockBrowserWindow,
  Menu: { getApplicationMenu: vi.fn(() => null) },
  dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) },
  ipcMain: {
    handle: vi.fn((channel: string, listener: (...args: unknown[]) => unknown) => {
      mockState.ipcHandlers.set(channel, listener);
    }),
    on: vi.fn((channel: string, listener: (...args: unknown[]) => unknown) => {
      mockState.ipcListeners.set(channel, listener);
    }),
  },
  shell: { openExternal: vi.fn() },
}));

import { MainWindowService } from "./window";
import { registerWindowControlIpc } from "./window-controls";

describe("MainWindowService visibility lifecycle", () => {
  beforeEach(() => {
    mockState.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createService() {
    return new MainWindowService({
      dirname: __dirname,
      isDev: false,
      isQuitting: () => false,
      onDidStartLoading: vi.fn(),
      onRendererReady: vi.fn(),
    });
  }

  it("leaves Chromium backgroundThrottling at its default (enabled) on all platforms", () => {
    const service = createService();
    service.createWindow();
    const win = mockState.createdWindows[0]!;
    const webPreferences = win.options.webPreferences as Record<string, unknown>;
    expect(webPreferences.backgroundThrottling).toBeUndefined();
  });

  it("publishes deduplicated window-visible-changed without firing on focus or blur", () => {
    const service = createService();
    service.createWindow();
    const win = mockState.createdWindows[0] as unknown as InstanceType<typeof mockState.MockBrowserWindow>;

    const visibleCalls = () =>
      win.send.mock.calls
        .filter(([channel]) => channel === "window-visible-changed")
        .map(([, value]) => value);
    const activeCalls = () =>
      win.send.mock.calls
        .filter(([channel]) => channel === "window-active-changed")
        .map(([, value]) => value);

    expect(service.isMainWindowVisible()).toBe(false);

    // handleRendererReady shows the window and publishes visibility once.
    expect(service.handleRendererReady(win.webContents.id)).toBe(true);
    expect(service.isMainWindowVisible()).toBe(true);
    expect(visibleCalls()).toEqual([true]);

    // Focus/blur must update window-active-changed only, NEVER window-visible-changed.
    win.focused = false;
    win.emit("blur");
    win.focused = true;
    win.emit("focus");
    expect(visibleCalls()).toEqual([true]);
    expect(activeCalls()).toEqual([false, true, false, true]);

    // Maximize/unmaximize while already visible are deduplicated.
    win.maximize();
    win.unmaximize();
    expect(visibleCalls()).toEqual([true]);

    // Minimize -> false, repeated hide -> deduplicated, restore while hidden -> still false, show -> true.
    win.minimize();
    expect(service.isMainWindowVisible()).toBe(false);
    expect(visibleCalls()).toEqual([true, false]);

    win.hide();
    expect(visibleCalls()).toEqual([true, false]);

    win.restore();
    expect(service.isMainWindowVisible()).toBe(false);
    expect(visibleCalls()).toEqual([true, false]);

    win.show();
    expect(service.isMainWindowVisible()).toBe(true);
    expect(visibleCalls()).toEqual([true, false, true]);

    // Screen lock and system suspend gate visibility cleanly.
    service.setScreenLocked(true);
    expect(service.isMainWindowVisible()).toBe(false);
    expect(visibleCalls()).toEqual([true, false, true, false]);

    service.setSystemSuspended(true);
    expect(visibleCalls()).toEqual([true, false, true, false]);

    service.setScreenLocked(false);
    expect(service.isMainWindowVisible()).toBe(false);
    expect(visibleCalls()).toEqual([true, false, true, false]);

    service.setSystemSuspended(false);
    expect(service.isMainWindowVisible()).toBe(true);
    expect(visibleCalls()).toEqual([true, false, true, false, true]);

    // Navigation resets lastPublishedVisible so handleRendererReady re-publishes current state.
    win.webContents.emit("did-start-navigation", {
      isMainFrame: true,
      isSameDocument: false,
      url: "app://tungstn/index.html",
    });
    expect(service.handleRendererReady(win.webContents.id)).toBe(true);
    expect(visibleCalls()).toEqual([true, false, true, false, true, true]);
  });

  it("exposes get-window-visible via registerWindowControlIpc only to trusted senders", () => {
    const service = createService();
    service.createWindow();
    const win = mockState.createdWindows[0] as unknown as InstanceType<typeof mockState.MockBrowserWindow>;
    let trusted = true;

    registerWindowControlIpc({
      isDev: false,
      getMainWindow: () => service.getMainWindow(),
      isMainWindowVisible: () => service.isMainWindowVisible(),
      isTrustedIpcSender: () => trusted,
    });

    const handler = mockState.ipcHandlers.get("get-window-visible");
    expect(handler).toBeTypeOf("function");

    const fakeEvent = {} as IpcMainInvokeEvent;
    expect(handler!(fakeEvent)).toBe(false);

    win.show();
    expect(handler!(fakeEvent)).toBe(true);

    service.setScreenLocked(true);
    expect(handler!(fakeEvent)).toBe(false);

    service.setScreenLocked(false);
    trusted = false;
    expect(handler!(fakeEvent)).toBe(false);
  });
});
