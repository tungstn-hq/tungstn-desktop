import { useCallback, useEffect, useState } from "react";
import { Bell, BellOff, LockKeyhole, LockOpen, MessageCircle, RotateCcw, Settings, Volume2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SettingsChoiceButton, SettingsPanel, SettingsPanelHeading } from "@/shared/settings-shell";
import * as roomBridge from "@/core/bridge/rooms";
import type {
  RoomNotificationModeSetting,
  RoomNotificationSettingsState,
} from "@/core/types";
import type { RoomSettingsContext } from "../../context/room-settings-context";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import {
  NotificationSoundSelectorRow,
  isNotificationSoundPreviewActive,
  normalizeNotificationSoundValue,
  previewNotificationSound,
  stopNotificationSoundPreview,
  type SoundPreferenceValue,
} from "@/features/notifications";
import {
  formatNotificationCount,
  pushRuleLabel,
  roomNotificationModeDescription,
  roomNotificationModeLabel,
  roomNotificationModeOptions,
} from "../../model/room-notification-settings";

function ErrorNotice({ message }: { message: string }) {
  return (
    <div role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
      {message}
    </div>
  );
}

function countStat(label: string, value: number) {
  return (
    <div className="space-y-1">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-lg font-semibold tabular-nums text-foreground">
        {formatNotificationCount(value)}
      </div>
    </div>
  );
}

function modeIcon(mode: RoomNotificationModeSetting) {
  if (mode === "DontNotify") return BellOff;
  if (mode === "MentionsOnly") return MessageCircle;
  if (mode === "Default") return RotateCcw;
  return Bell;
}

export function RoomNotificationsSettingsTab({
  openGlobalNotificationSettings,
  reloadRoom,
  reloadSpaces,
  room,
}: RoomSettingsContext) {
  const { t } = useTranslation();
  const [settings, setSettings] = useState<RoomNotificationSettingsState | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const roomSound = usePreference<SoundPreferenceValue | null>(
    preferenceKeys.roomNotificationSound(room.client_id, room.room_id),
    null,
  );
  const globalMessageSound = usePreference<SoundPreferenceValue>(
    preferenceKeys.notificationSoundMessage,
    "notify:M_1",
  );
  const audioEnabled = usePreference<boolean>(
    preferenceKeys.notificationAudioEnabled,
    true,
  );
  const audioVolume = usePreference<number>(preferenceKeys.notificationAudioVolume, 0.7);
  const [isPreviewingRoomSound, setIsPreviewingRoomSound] = useState(false);

  const loadSettings = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      setSettings(
        await roomBridge.getRoomNotificationSettings(room.client_id, room.room_id),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsLoading(false);
    }
  }, [room.client_id, room.room_id]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    return () => {
      stopNotificationSoundPreview();
    };
  }, []);

  const handleModeChange = async (mode: RoomNotificationModeSetting) => {
    if (!settings || settings.mode === mode || isSaving) return;

    setIsSaving(true);
    setError(null);
    try {
      await roomBridge.setRoomNotificationSetting(room.client_id, room.room_id, mode);
      await reloadRoom();
      await reloadSpaces();
      await loadSettings();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsSaving(false);
    }
  };

  const effectiveRoomSound = roomSound.value ?? globalMessageSound.value;
  const soundPreferenceLoading =
    roomSound.isLoading ||
    globalMessageSound.isLoading ||
    audioEnabled.isLoading ||
    audioVolume.isLoading;

  const handleRoomSoundPreview = async () => {
    const normalizedValue = normalizeNotificationSoundValue(
      effectiveRoomSound,
      "message",
    );

    if (isPreviewingRoomSound && isNotificationSoundPreviewActive(normalizedValue)) {
      stopNotificationSoundPreview();
      setIsPreviewingRoomSound(false);
      return;
    }

    setIsPreviewingRoomSound(true);
    try {
      await previewNotificationSound(normalizedValue, audioVolume.value, {
        onEnded: () => setIsPreviewingRoomSound(false),
      });
      if (!isNotificationSoundPreviewActive(normalizedValue)) {
        setIsPreviewingRoomSound(false);
      }
    } catch {
      stopNotificationSoundPreview();
      setIsPreviewingRoomSound(false);
    }
  };

  const stopRoomSoundPreviewForSelectionChange = () => {
    stopNotificationSoundPreview();
    setIsPreviewingRoomSound(false);
  };

  if (isLoading && !settings) {
    return (
      <p className="text-sm text-muted-foreground">
        {t("roomSettings.notifications.loading", { defaultValue: "Loading notifications..." })}
      </p>
    );
  }

  if (!settings) {
    return error ? <ErrorNotice message={error} /> : null;
  }

  return (
    <div className="space-y-10">
      <div className="flex justify-end">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={openGlobalNotificationSettings}
        >
          <Settings className="h-4 w-4" />
          {t("roomSettings.notifications.globalSettings", {
            defaultValue: "Global settings",
          })}
        </Button>
      </div>

      {error && <ErrorNotice message={error} />}

      <SettingsPanel
        heading={(
          <SettingsPanelHeading
            title={t("roomSettings.notifications.modeTitle", { defaultValue: "Notification mode" })}
            description={t("roomSettings.notifications.effectiveRule", {
              defaultValue: "Effective rule: {{rule}}",
              rule: pushRuleLabel(t, settings.effective_push_rule),
            })}
          />
        )}
        action={(
          <div className="text-right text-xs text-muted-foreground">
            {t("roomSettings.notifications.defaultRule", {
              defaultValue: "Default: {{rule}}",
              rule: pushRuleLabel(t, settings.default_push_rule),
            })}
          </div>
        )}
      >
        <div className="grid gap-2 @xl/settings-main:grid-cols-2">
          {roomNotificationModeOptions.map((mode) => (
            <SettingsChoiceButton
              key={mode}
              label={roomNotificationModeLabel(t, mode)}
              description={roomNotificationModeDescription(t, mode)}
              icon={modeIcon(mode)}
              selected={settings.mode === mode}
              disabled={isSaving}
              showCheck
              onClick={() => void handleModeChange(mode)}
            />
          ))}
        </div>
      </SettingsPanel>

      <SettingsPanel
        heading={(
          <SettingsPanelHeading
            title={t("roomSettings.notifications.stateTitle", { defaultValue: "Current state" })}
          />
        )}
        action={(
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary" className="font-normal">
              {settings.is_direct
                ? t("roomSettings.notifications.roomType.direct", { defaultValue: "Direct room" })
                : t("roomSettings.notifications.roomType.room", { defaultValue: "Room" })}
            </Badge>
            <Badge variant="secondary" className="gap-1 font-normal">
              {settings.is_encrypted ? (
                <LockKeyhole className="size-3" aria-hidden="true" />
              ) : (
                <LockOpen className="size-3" aria-hidden="true" />
              )}
              {settings.is_encrypted
                ? t("roomSettings.notifications.encryption.encrypted", { defaultValue: "Encrypted" })
                : t("roomSettings.notifications.encryption.unencrypted", { defaultValue: "Not encrypted" })}
            </Badge>
          </div>
        )}
      >
        <div className="grid gap-4 sm:grid-cols-3">
          {countStat(
            t("roomSettings.notifications.counts.unread", { defaultValue: "Unread" }),
            settings.unread_count,
          )}
          {countStat(
            t("roomSettings.notifications.counts.notifications", { defaultValue: "Notifications" }),
            settings.notification_count,
          )}
          {countStat(
            t("roomSettings.notifications.counts.highlights", { defaultValue: "Highlights" }),
            settings.highlight_count,
          )}
        </div>
      </SettingsPanel>

      <SettingsPanel
        heading={(
          <SettingsPanelHeading
            title={t("roomSettings.notifications.soundTitle", { defaultValue: "Room sound" })}
            description={t("roomSettings.notifications.soundDescription", {
              defaultValue: "Choose a message sound for this room on this account and device.",
            })}
          />
        )}
        action={(
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={roomSound.value === null || soundPreferenceLoading}
            onClick={() => {
              stopRoomSoundPreviewForSelectionChange();
              void roomSound.setValue(null);
            }}
          >
            <RotateCcw className="h-4 w-4" />
            {t("roomSettings.notifications.soundReset", {
              defaultValue: "Use global",
            })}
          </Button>
        )}
      >
        <NotificationSoundSelectorRow
          kind="message"
          label={t("roomSettings.notifications.messageSound.title", {
            defaultValue: "Message sound",
          })}
          description={
            roomSound.value === null
              ? t("roomSettings.notifications.messageSound.globalDescription", {
                  defaultValue: "Using the global message sound until you choose a room sound.",
                })
              : t("roomSettings.notifications.messageSound.roomDescription", {
                  defaultValue: "Overrides the global message sound for this room.",
                })
          }
          icon={<Volume2 className="h-4 w-4" />}
          value={effectiveRoomSound}
          disabled={soundPreferenceLoading || !audioEnabled.value}
          previewing={isPreviewingRoomSound}
          onValueChange={(value) => {
            stopRoomSoundPreviewForSelectionChange();
            void roomSound.setValue(value);
          }}
          onPreview={() => void handleRoomSoundPreview()}
        />
      </SettingsPanel>
    </div>
  );
}
