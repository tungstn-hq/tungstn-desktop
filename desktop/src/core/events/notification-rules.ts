import type { NotificationDeliveryItem } from "@/core/types";

export type NotificationLevel = "all" | "mentions" | "mute";

export function shouldShowDesktopNotification(
  payload: NotificationDeliveryItem,
  options: {
    enabled: boolean;
    level: NotificationLevel;
    isActiveRoom: boolean;
    isWindowFocused: boolean;
    permission: NotificationPermission;
  },
): boolean {
  if (!options.enabled) return false;
  if (options.permission !== "granted") return false;
  if (options.level === "mute") return false;
  if (options.isActiveRoom && options.isWindowFocused) return false;
  if (options.level === "all") return true;

  return payload.is_direct || payload.mentions_user;
}

export function shouldPlayNotificationSound(
  payload: NotificationDeliveryItem,
  options: {
    enabled: boolean;
    onlyWhenUnfocused: boolean;
    level: NotificationLevel;
    isWindowFocused: boolean;
    suppressedByPresence: boolean;
  },
): boolean {
  if (!options.enabled) return false;
  if (options.suppressedByPresence) return false;
  if (payload.is_call) return false;
  if (options.onlyWhenUnfocused && options.isWindowFocused) return false;
  if (options.level === "mute") return false;
  if (options.level === "all") return true;

  return payload.is_direct || payload.mentions_user;
}

export function getNotificationAudioKind(payload: NotificationDeliveryItem): "message" | "mention" {
  return payload.mentions_user ? "mention" : "message";
}
