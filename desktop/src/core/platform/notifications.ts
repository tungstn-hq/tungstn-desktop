import { getElectronApi } from "./electron-api";
import type { IncomingCallNotification } from "../../../electron/preload-api";
import type {
  AppEvent,
  InboxMention,
  NotificationClickedPayload,
  NotificationDeliveryItem,
  NotificationMainContext,
  NotificationMainPolicy,
} from "@/core/types";

const noopUnlisten = () => {};

export type { IncomingCallNotification } from "../../../electron/preload-api";

export function onCoreEvent(callback: (event: AppEvent) => void): () => void {
  return getElectronApi()?.onCoreEvent?.((event) => callback(event as AppEvent))
    ?? noopUnlisten;
}

export function onNotificationClicked(
  callback: (payload: NotificationClickedPayload) => void,
  onReady?: () => void,
): () => void {
  const api = getElectronApi();
  if (!api?.onNotificationClicked) { onReady?.(); return noopUnlisten; }
  return api.onNotificationClicked(payload => callback(payload as NotificationClickedPayload), onReady);
}

export function onNotificationDelivered(
  callback: (payload: NotificationDeliveryItem) => void,
): () => void {
  return getElectronApi()?.onNotificationDelivered?.((payload) =>
    callback(payload as NotificationDeliveryItem),
  ) ?? noopUnlisten;
}

export function onInboxMentions(callback: (clientId: string, mentions: InboxMention[]) => void): () => void {
  return getElectronApi()?.onInboxMentions?.(callback) ?? noopUnlisten;
}

export function updateNotificationMainPolicy(
  policy: NotificationMainPolicy,
): void {
  getElectronApi()?.updateNotificationMainPolicy?.(policy);
}

export function updateNotificationMainContext(
  context: NotificationMainContext,
): void {
  getElectronApi()?.updateNotificationMainContext?.(context);
}

export function setAppBadgeCount(count: number): void {
  getElectronApi()?.setAppBadgeCount?.(count);
}

export function notifyIncomingCall(payload: IncomingCallNotification): void {
  getElectronApi()?.notifyIncomingCall?.(payload);
}

export function acknowledgeNavigation(requestId: string): void {
  getElectronApi()?.acknowledgeNavigation?.(requestId);
}
