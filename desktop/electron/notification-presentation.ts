import { queueNotificationNavigation } from "./navigation-click-ipc";
import {
  Notification as ElectronNotification,
  type BrowserWindow,
  type NativeImage,
} from "electron";

interface NativeNotificationPresentation {
  body: string;
  clientId: string;
  closeAfterMs: number;
  eventId: string;
  getMainWindow: () => BrowserWindow | null;
  icon: NativeImage | null;
  isActiveClient: () => boolean;
  roomId: string;
  title: string;
}

export function nativeNotificationsAreSupported(): boolean {
  return ElectronNotification.isSupported();
}

export function notificationBodyForPlatform(
  body: string,
  platform: NodeJS.Platform,
): string {
  if (platform !== "linux") return body;
  return body.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function presentNativeNotification(
  presentation: NativeNotificationPresentation,
): void {
  let notification = createAndShowNotification(
    presentation,
    presentation.icon,
  );
  if (!notification && presentation.icon) {
    notification = createAndShowNotification(presentation, null);
  }
  if (!notification) return;
  setTimeout(() => notification.close(), presentation.closeAfterMs);
}

function createAndShowNotification(
  presentation: NativeNotificationPresentation,
  icon: NativeImage | null,
): ElectronNotification | null {
  try {
    const notification = new ElectronNotification({
      title: presentation.title,
      body: notificationBodyForPlatform(
        presentation.body,
        process.platform,
      ),
      // Tungstn owns notification audio so the OS toast must stay silent.
      silent: true,
      ...(icon ? { icon } : {}),
    });
    notification.on("click", () => {
      const focusedWindow = presentation.getMainWindow();
      if (!focusedWindow) return;
      if (!focusedWindow.isVisible()) focusedWindow.show();
      focusedWindow.focus();
      queueNotificationNavigation(presentation.clientId, presentation.roomId, presentation.eventId);
    });
    notification.show();
    return notification;
  } catch {
    return null;
  }
}
