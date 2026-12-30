import { openFocusedEvent, useEventNavigation } from "@/features/navigation/event-navigation";
import { acknowledgeNavigation } from "@/core/platform/notifications";
import { openConversation } from "@/features/navigation/use-navigation-restoration";
import { useNavigationStore } from "@/features/navigation/navigation-store";
import { useNotificationTimelineScope } from "@/features/timeline";
import { toast } from "sonner";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  onInboxMentions,
  onNotificationClicked,
  setAppBadgeCount,
  updateNotificationMainContext,
  updateNotificationMainPolicy,
} from "@/core/bridge/events";
import type { RoomNotificationState } from "@/core/types";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { useClientStore } from "@/stores/client-store";
import { useNotificationStore } from "@/stores/notification-store";
import { useRoomStore } from "@/stores/room-store";

export const MAX_APP_BADGE_COUNT = 9999;

export function getAppBadgeCount(
  activeClientId: string | null | undefined,
  roomNotifications: Record<string, RoomNotificationState>,
): number {
  if (!activeClientId) return 0;
  let count = 0;
  for (const room of Object.values(roomNotifications)) {
    if (room.client_id !== activeClientId) continue;
    if (room.push_rule === "DontNotify") continue;
    if (room.push_rule === "MentionsOnly") {
      if (room.highlight_count <= 0) continue;
    } else if (room.unread_count <= 0 && room.highlight_count <= 0) {
      continue;
    }
    count += 1;
    if (count >= MAX_APP_BADGE_COUNT) return MAX_APP_BADGE_COUNT;
  }
  return count;
}

export function useNotificationMainPolicySync() {
  const clientId = useClientStore((state) => state.activeClientId);
  const preview = usePreference<boolean>(preferenceKeys.showNotificationPreview, true);
  const desktopNotificationsEnabled = usePreference<boolean>(preferenceKeys.desktopNotificationsEnabled, true);
  const notificationLevel = usePreference<"all" | "mentions" | "mute">(preferenceKeys.notificationLevel, "all");

  useEffect(() => {
    updateNotificationMainPolicy({
      clientId,
      desktopEnabled: !desktopNotificationsEnabled.isLoading && !notificationLevel.isLoading && desktopNotificationsEnabled.value,
      showPreview: !preview.isLoading && !preview.loadFailed && preview.value,
      level: notificationLevel.value,
    });
  }, [clientId, desktopNotificationsEnabled.isLoading, desktopNotificationsEnabled.value, notificationLevel.isLoading, notificationLevel.value, preview.isLoading, preview.loadFailed, preview.value]);
}

export function useAppBadgeCountSync() {
  const activeClientId = useClientStore((state) => state.activeClientId);
  const roomNotifications = useNotificationStore((state) => state.roomNotifications);
  const badgeCount = getAppBadgeCount(activeClientId, roomNotifications);

  useEffect(() => {
    setAppBadgeCount(badgeCount);
  }, [badgeCount]);

  useEffect(() => {
    return () => setAppBadgeCount(0);
  }, []);
}

export function useNotificationMainContextSync() {
  const activeClientId = useClientStore((state) => state.activeClientId);
  const activeRoomId = useRoomStore((state) => state.activeRoomId);

  const { activeThreadRootId } = useNotificationTimelineScope(activeClientId, activeRoomId);

  useEffect(() => {
    const unsubscribe = onInboxMentions((clientId, mentions) => {
      if (clientId === useClientStore.getState().activeClientId) useNotificationStore.setState({ mentions });
    });
    const emit = () => {
      updateNotificationMainContext({
        activeClientId,
        activeRoomId,
        activeThreadRootId,
        windowFocused: document.hasFocus(),
      });
    };
    emit();
    window.addEventListener("focus", emit);
    window.addEventListener("blur", emit);
    document.addEventListener("visibilitychange", emit);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", emit);
      window.removeEventListener("blur", emit);
      document.removeEventListener("visibilitychange", emit);
    };
  }, [activeClientId, activeRoomId, activeThreadRootId]);
}

// Electron replays its latest pending click on every renderer-ready handshake.
// Account selection also remounts MainPage within the same renderer.
let lastAcknowledgedClick: string | undefined;

export function useNotificationClickActions() {
  const [ready, setReady] = useState(false);
  const { t } = useTranslation();
  useEffect(() => {
    let waiting: { id: string; roomRevision?: number } | undefined;
    const acknowledge = (id: string) => {
      waiting = undefined;
      if (id === lastAcknowledgedClick) return;
      lastAcknowledgedClick = id;
      acknowledgeNavigation(id);
    };
    const check = () => {
      if (!waiting) return;
      if (waiting.roomRevision !== undefined) {
        const navigation = useNavigationStore.getState();
        if (navigation.revision !== waiting.roomRevision || !navigation.pending) acknowledge(waiting.id);
        return;
      }
      const request = useEventNavigation.getState().request;
      if (request?.notificationId !== waiting.id || request.status === "failed" || request.placementFinished) acknowledge(waiting.id);
    };
    const unsubscribe = useNavigationStore.subscribe(check);
    const unsubscribeEvent = useEventNavigation.subscribe(check);
    const unlisten = onNotificationClicked((payload) => {
      const id = payload.requestId;
      if (id && (id === waiting?.id || id === lastAcknowledgedClick)) return;
      if (waiting) acknowledge(waiting.id);
      const client = useClientStore.getState();
      if (!client.clientIds.includes(payload.clientId)) {
        toast.error(t("inbox.notificationAccount", { defaultValue: "Sign in to the notification's account to open this conversation." }));
        if (id) acknowledge(id);
        return;
      }
      if (payload.eventId) {
        if (!id || useEventNavigation.getState().request?.notificationId !== id) {
          if (!id && client.activeClientId !== payload.clientId) void client.switchAccount(payload.clientId);
          openFocusedEvent(payload.clientId, payload.roomId, payload.eventId, undefined, id);
        }
        if (id) waiting = { id };
      } else {
        if (client.activeClientId !== payload.clientId) void client.switchAccount(payload.clientId);
        openConversation(payload.clientId, payload.roomId);
        if (id) waiting = { id, roomRevision: useNavigationStore.getState().revision };
      }
      check();
    }, () => setReady(true));
    return () => { unsubscribe(); unsubscribeEvent(); unlisten(); };
  }, [t]);
  return ready;
}
