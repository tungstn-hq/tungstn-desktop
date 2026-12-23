import { useEffect } from "react";
import { onNotificationDelivered } from "@/core/bridge/events";
import { getPreference } from "@/core/bridge/preferences";
import { getNotificationAudioKind, shouldPlayNotificationSound } from "@/core/events/notification-rules";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { useClientStore } from "@/stores/client-store";
import {
  type SoundPreferenceValue,
  playNotificationSound,
  setNotificationAudioConfig,
} from "@/features/notifications";

export function useNotificationAudioService() {
  const activeClientId = useClientStore((state) => state.activeClientId);
  const notificationLevel = usePreference<"all" | "mentions" | "mute">(preferenceKeys.notificationLevel, "all");
  const notificationAudioEnabled = usePreference<boolean>(preferenceKeys.notificationAudioEnabled, true);
  const notificationAudioOnlyWhenUnfocused = usePreference<boolean>(preferenceKeys.notificationAudioOnlyWhenUnfocused, false);
  const notificationAudioVolume = usePreference<number>(preferenceKeys.notificationAudioVolume, 0.7);
  const notificationSoundMessage = usePreference<SoundPreferenceValue>(preferenceKeys.notificationSoundMessage, "notify:M_1");
  const notificationSoundMention = usePreference<SoundPreferenceValue>(preferenceKeys.notificationSoundMention, "notify:M_2");
  const notificationSoundIncomingCall = usePreference<SoundPreferenceValue>(preferenceKeys.notificationSoundIncomingCall, "ring:A");
  const notificationSoundOutgoingCall = usePreference<SoundPreferenceValue>(preferenceKeys.notificationSoundOutgoingCall, "ring:B");
  const notificationAudioSuppressedByPresence = usePreference<boolean>(preferenceKeys.notificationAudioSuppressedByPresence, false);

  useEffect(() => {
    setNotificationAudioConfig({
      enabled: notificationAudioEnabled.value,
      onlyWhenUnfocused: notificationAudioOnlyWhenUnfocused.value,
      volume: notificationAudioVolume.value,
      messageSound: notificationSoundMessage.value,
      mentionSound: notificationSoundMention.value,
      incomingCallSound: notificationSoundIncomingCall.value,
      outgoingCallSound: notificationSoundOutgoingCall.value,
      suppressedByPresence: notificationAudioSuppressedByPresence.value,
    });
  }, [
    notificationAudioEnabled.value,
    notificationAudioOnlyWhenUnfocused.value,
    notificationAudioVolume.value,
    notificationSoundMessage.value,
    notificationSoundMention.value,
    notificationSoundIncomingCall.value,
    notificationSoundOutgoingCall.value,
    notificationAudioSuppressedByPresence.value,
  ]);

  useEffect(() => {
    const unlisten = onNotificationDelivered((payload) => {
      if (!activeClientId || payload.client_id !== activeClientId) return;
      const isWindowFocused = document.hasFocus();

      const shouldPlaySound = shouldPlayNotificationSound(payload, {
        enabled: notificationAudioEnabled.value,
        onlyWhenUnfocused: notificationAudioOnlyWhenUnfocused.value,
        level: notificationLevel.value,
        isWindowFocused,
        suppressedByPresence: notificationAudioSuppressedByPresence.value,
      });

      if (!shouldPlaySound) return;
      void (async () => {
        const kind = getNotificationAudioKind(payload);
        const roomSoundPreference = await getPreference(
          preferenceKeys.roomNotificationSound(payload.client_id, payload.room_id),
        ).catch(() => null);
        const soundOverride =
          typeof roomSoundPreference === "string" && roomSoundPreference.length > 0
            ? roomSoundPreference
            : null;

        await playNotificationSound(kind, {
          soundOverride,
          windowFocused: isWindowFocused,
        });
      })();
    });

    return unlisten;
  }, [
    activeClientId,
    notificationLevel.value,
    notificationAudioEnabled.value,
    notificationAudioOnlyWhenUnfocused.value,
    notificationAudioSuppressedByPresence.value,
  ]);
}
