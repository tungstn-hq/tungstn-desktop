import {
  notifyIncomingCall as notifyIncomingCallPlatform,
  onCoreEvent as onCorePlatformEvent,
  onNotificationClicked as onPlatformNotificationClicked,
  onNotificationDelivered as onPlatformNotificationDelivered,
  setAppBadgeCount as setPlatformAppBadgeCount,
  updateNotificationMainContext as updatePlatformNotificationMainContext,
  updateNotificationMainPolicy as updatePlatformNotificationMainPolicy,
  type IncomingCallNotification,
} from "@/core/platform/notifications";
export { onInboxMentions } from "@/core/platform/notifications";
import type {
  AppEvent,
  NotificationClickedPayload,
  NotificationDeliveryItem,
  NotificationMainContext,
  NotificationMainPolicy,
} from "../types";

/**
 * Subscribe to all events from the Rust core.
 * Returns an unlisten function for cleanup.
 */
export function onCoreEvent(callback: (event: AppEvent) => void): () => void {
  return onCorePlatformEvent(callback);
}

export function onNotificationClicked(
  callback: (payload: NotificationClickedPayload) => void,
  onReady?: () => void,
): () => void {
  return onPlatformNotificationClicked(callback, onReady);
}

export function onNotificationDelivered(
  callback: (payload: NotificationDeliveryItem) => void,
): () => void {
  return onPlatformNotificationDelivered(callback);
}

export function updateNotificationMainPolicy(
  policy: NotificationMainPolicy,
): void {
  updatePlatformNotificationMainPolicy(policy);
}

export function updateNotificationMainContext(
  context: NotificationMainContext,
): void {
  updatePlatformNotificationMainContext(context);
}

export function setAppBadgeCount(count: number): void {
  setPlatformAppBadgeCount(count);
}

/**
 * Ask the main process to surface the window and show an OS notification for
 * an incoming 1:1 voice call. No-op in non-Electron test environments.
 */
export function notifyIncomingCall(payload: IncomingCallNotification): void {
  notifyIncomingCallPlatform(payload);
}
