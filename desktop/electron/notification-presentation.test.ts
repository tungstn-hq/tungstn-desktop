import type { BrowserWindow, NativeImage } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electronMocks = vi.hoisted(() => ({
  constructNotification: vi.fn(),
  isSupported: vi.fn(),
  enqueue: vi.fn(),
}));

vi.mock("electron", () => {
  function Notification(options: unknown): unknown {
    return electronMocks.constructNotification(options);
  }
  Notification.isSupported = electronMocks.isSupported;
  return { Notification };
});

vi.mock("./navigation-click-ipc", () => ({ queueNotificationNavigation: electronMocks.enqueue }));

import {
  nativeNotificationsAreSupported,
  notificationBodyForPlatform,
  presentNativeNotification,
} from "./notification-presentation";

interface MockNotification {
  click: () => void;
  close: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  show: ReturnType<typeof vi.fn>;
}

function createMockNotification(): MockNotification {
  let click = () => {};
  return {
    get click() {
      return click;
    },
    close: vi.fn(),
    on: vi.fn((event: string, listener: () => void) => {
      if (event === "click") click = listener;
    }),
    show: vi.fn(),
  };
}

function presentation(icon: NativeImage | null) {
  const webContents = { send: vi.fn() };
  const mainWindow = {
    focus: vi.fn(),
    isVisible: vi.fn(() => false),
    show: vi.fn(),
    webContents,
  };
  return {
    mainWindow,
    request: {
      body: "Hello",
      clientId: "client-1",
      closeAfterMs: 6000,
      eventId: "$event",
      getMainWindow: () => mainWindow as unknown as BrowserWindow,
      icon,
      isActiveClient: () => true,
      roomId: "!room:example.org",
      title: "Alice",
    },
  };
}

describe("native notification presentation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    electronMocks.constructNotification.mockReset();
    electronMocks.isSupported.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses Electron's platform support result", () => {
    electronMocks.isSupported.mockReturnValue(true);
    expect(nativeNotificationsAreSupported()).toBe(true);
    electronMocks.isSupported.mockReturnValue(false);
    expect(nativeNotificationsAreSupported()).toBe(false);
  });

  it("escapes notification markup only for Linux daemons", () => {
    expect(notificationBodyForPlatform("<b>Alice &amp; Bob</b>", "linux")).toBe(
      "&lt;b&gt;Alice &amp;amp; Bob&lt;/b&gt;",
    );
    expect(notificationBodyForPlatform("<b>Alice</b>", "darwin")).toBe(
      "<b>Alice</b>",
    );
    expect(notificationBodyForPlatform("<b>Alice</b>", "win32")).toBe(
      "<b>Alice</b>",
    );
  });

  it("suppresses OS audio and routes clicks to the Matrix room", () => {
    const notification = createMockNotification();
    electronMocks.constructNotification.mockReturnValue(notification);
    const icon = { kind: "avatar" } as unknown as NativeImage;
    const { mainWindow, request } = presentation(icon);

    presentNativeNotification(request);

    expect(electronMocks.constructNotification).toHaveBeenCalledWith({
      body: "Hello",
      icon,
      silent: true,
      title: "Alice",
    });
    expect(notification.show).toHaveBeenCalledOnce();
    notification.click();
    expect(mainWindow.show).toHaveBeenCalledOnce();
    expect(mainWindow.focus).toHaveBeenCalledOnce();
    expect(electronMocks.enqueue).toHaveBeenCalledWith(
      "client-1", "!room:example.org", "$event",
    );
    vi.advanceTimersByTime(6000);
    expect(notification.close).toHaveBeenCalledOnce();
  });

  it("omits the icon so the OS uses the application icon", () => {
    const notification = createMockNotification();
    electronMocks.constructNotification.mockReturnValue(notification);
    const { request } = presentation(null);

    presentNativeNotification(request);

    expect(electronMocks.constructNotification).toHaveBeenCalledWith({
      body: "Hello",
      silent: true,
      title: "Alice",
    });
  });

  it("retries without the avatar if native presentation rejects it", () => {
    const fallbackNotification = createMockNotification();
    electronMocks.constructNotification
      .mockImplementationOnce(() => {
        throw new Error("unsupported icon");
      })
      .mockReturnValueOnce(fallbackNotification);
    const icon = { kind: "avatar" } as unknown as NativeImage;
    const { request } = presentation(icon);

    expect(() => presentNativeNotification(request)).not.toThrow();

    expect(electronMocks.constructNotification).toHaveBeenNthCalledWith(1, {
      body: "Hello",
      icon,
      silent: true,
      title: "Alice",
    });
    expect(electronMocks.constructNotification).toHaveBeenNthCalledWith(2, {
      body: "Hello",
      silent: true,
      title: "Alice",
    });
    expect(fallbackNotification.show).toHaveBeenCalledOnce();
  });
});
