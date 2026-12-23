import { Bell, BellOff, MessageSquare } from "lucide-react";
import { useEffect, useState } from "react";
import { Slider } from "@/components/ui/slider";
import { SettingsChoiceButton } from "@/shared/settings-shell";
import { PreferenceToggleRow } from "@/features/settings/components/preference-toggle-row";
import { SettingsCard } from "@/features/settings/components/settings-card";
import { settings } from "@/features/settings/model/settings-registry";
import { useToggleSetting } from "@/features/settings/model/use-toggle-setting";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import {
  NotificationSoundSelectorRow,
  isNotificationSoundPreviewActive,
  normalizeNotificationSoundValue,
  previewNotificationSound,
  stopNotificationSoundPreview,
  type NotificationAudioKind,
  type SoundPreferenceValue,
} from "@/features/notifications";
import { useTranslation } from "react-i18next";

type NotificationLevel = "all" | "mentions" | "mute";

export function NotificationsSettingsSection() {
  const { t } = useTranslation();
  const enabled = useToggleSetting(settings.notifications.desktopEnabled);
  const level = usePreference<string>(preferenceKeys.notificationLevel, "all");
  const preview = useToggleSetting(settings.notifications.showPreview);
  const audioEnabled = useToggleSetting(settings.notifications.audioEnabled);
  const onlyWhenUnfocused = useToggleSetting(
    settings.notifications.audioOnlyWhenUnfocused,
  );
  const audioVolume = usePreference<number>(preferenceKeys.notificationAudioVolume, 0.7);
  const messageSound = usePreference<SoundPreferenceValue>(preferenceKeys.notificationSoundMessage, "notify:M_1");
  const mentionSound = usePreference<SoundPreferenceValue>(preferenceKeys.notificationSoundMention, "notify:M_2");
  const incomingCallSound = usePreference<SoundPreferenceValue>(preferenceKeys.notificationSoundIncomingCall, "ring:A");
  const outgoingCallSound = usePreference<SoundPreferenceValue>(preferenceKeys.notificationSoundOutgoingCall, "ring:B");
  const [previewingKey, setPreviewingKey] = useState<NotificationAudioKind | null>(null);

  const isLoading =
    enabled.isLoading ||
    level.isLoading ||
    audioEnabled.isLoading ||
    onlyWhenUnfocused.isLoading ||
    audioVolume.isLoading ||
    messageSound.isLoading ||
    mentionSound.isLoading ||
    incomingCallSound.isLoading ||
    outgoingCallSound.isLoading;

  useEffect(() => {
    return () => {
      stopNotificationSoundPreview();
    };
  }, []);

  const handlePreviewToggle = async (
    previewKey: NotificationAudioKind,
    value: SoundPreferenceValue,
  ) => {
    const normalizedValue = normalizeNotificationSoundValue(value, previewKey);

    if (previewingKey === previewKey && isNotificationSoundPreviewActive(normalizedValue)) {
      stopNotificationSoundPreview();
      setPreviewingKey(null);
      return;
    }

    setPreviewingKey(previewKey);
    try {
      await previewNotificationSound(normalizedValue, audioVolume.value, {
        loop: previewKey === "call-incoming" || previewKey === "call-outgoing",
        onEnded: () => {
          setPreviewingKey((current) => (current === previewKey ? null : current));
        },
      });
      if (!isNotificationSoundPreviewActive(normalizedValue)) {
        setPreviewingKey((current) => (current === previewKey ? null : current));
      }
    } catch {
      stopNotificationSoundPreview();
      setPreviewingKey(null);
    }
  };

  const stopPreviewForSelectionChange = () => {
    stopNotificationSoundPreview();
    setPreviewingKey(null);
  };

  return (
    <div className="space-y-10">
      <SettingsCard
        setting={settings.notifications.desktop}
        description={t("settings.notifications.desktop.description", {
          defaultValue: "Control whether this app shows OS-level notification pop-ups.",
        })}
      >
        <PreferenceToggleRow
          setting={settings.notifications.desktopEnabled}
          description={t("settings.notifications.desktop.enable.description", {
            defaultValue: "Show a system notification for incoming messages.",
          })}
          checked={enabled.value}
          disabled={isLoading}
          onCheckedChange={(checked) => {
            void enabled.setValue(checked);
          }}
        />
        <PreferenceToggleRow
          setting={settings.notifications.showPreview}
          description={t("settings.notifications.desktop.preview.description", {
            defaultValue: "Include the message body in the system notification.",
          })}
          checked={preview.value}
          disabled={isLoading || preview.isLoading || !enabled.value}
          onCheckedChange={(checked) => { void preview.setValue(checked); }}
        />
      </SettingsCard>

      <SettingsCard
        setting={settings.notifications.level}
        description={t("settings.notifications.level.description", {
          defaultValue: "Choose which messages trigger a desktop notification.",
        })}
      >
        <div className="grid gap-2 @3xl/settings-main:grid-cols-3">
          <SettingsChoiceButton
            label={t("settings.notifications.level.all.title", { defaultValue: "All messages" })}
            description={t("settings.notifications.level.all.description", {
              defaultValue: "Notify on every message in any room.",
            })}
            icon={Bell}
            selected={level.value === "all"}
            disabled={isLoading || !enabled.value}
            onClick={() => void level.setValue("all" satisfies NotificationLevel)}
          />
          <SettingsChoiceButton
            label={t("settings.notifications.level.mentions.title", { defaultValue: "Mentions & DMs" })}
            description={t("settings.notifications.level.mentions.description", {
              defaultValue: "Notify only when you're mentioned or messaged directly.",
            })}
            icon={MessageSquare}
            selected={level.value === "mentions"}
            disabled={isLoading || !enabled.value}
            onClick={() => void level.setValue("mentions" satisfies NotificationLevel)}
          />
          <SettingsChoiceButton
            label={t("settings.notifications.level.mute.title", { defaultValue: "Mute" })}
            description={t("settings.notifications.level.mute.description", {
              defaultValue: "No notifications. You can still see unread counts.",
            })}
            icon={BellOff}
            selected={level.value === "mute"}
            disabled={isLoading || !enabled.value}
            onClick={() => void level.setValue("mute" satisfies NotificationLevel)}
          />
        </div>
        {!enabled.value ? (
          <p className="text-xs text-muted-foreground">
            {t("settings.notifications.level.disabledHint", {
              defaultValue: "Enable desktop notifications to choose a level.",
            })}
          </p>
        ) : null}
      </SettingsCard>

      <SettingsCard
        setting={settings.notifications.audio}
        description={t("settings.notifications.audio.description", {
          defaultValue: "Choose when the app plays notification sounds and which sounds to use.",
        })}
      >
        <PreferenceToggleRow
          setting={settings.notifications.audioEnabled}
          description={t("settings.notifications.audio.enable.description", {
            defaultValue: "Play sounds for messages, mentions, and calls.",
          })}
          checked={audioEnabled.value}
          disabled={isLoading}
          onCheckedChange={(checked) => {
            void audioEnabled.setValue(checked);
          }}
        />

        <PreferenceToggleRow
          setting={settings.notifications.audioOnlyWhenUnfocused}
          description={t("settings.notifications.audio.onlyUnfocused.description", {
            defaultValue: "Suppress notification audio while you're actively using the app.",
          })}
          checked={onlyWhenUnfocused.value}
          disabled={isLoading || !audioEnabled.value}
          onCheckedChange={(checked) => {
            void onlyWhenUnfocused.setValue(checked);
          }}
        />

        <div className="space-y-3 py-3">
          <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 basis-56">
              <p className="text-sm font-medium text-foreground">
                {t("settings.notifications.audio.volume.title", { defaultValue: "Volume" })}
              </p>
              <p className="text-xs text-muted-foreground">
                {t("settings.notifications.audio.volume.description", {
                  defaultValue: "Shared playback volume for all notification sounds.",
                })}
              </p>
            </div>
            <div className="min-w-16 shrink-0 rounded-md border border-border bg-background px-2.5 py-1 text-right text-sm text-foreground">
              {Math.round(audioVolume.value * 100)}%
            </div>
          </div>
          <Slider
            size="lg"
            min={0}
            max={1}
            step={0.05}
            value={[audioVolume.value]}
            disabled={isLoading || !audioEnabled.value}
            onValueChange={([value]) => {
              void audioVolume.setValue(value ?? 0.7);
            }}
          />
        </div>

        <NotificationSoundSelectorRow
          kind="message"
          label={t("settings.notifications.audio.messageSound.title", {
            defaultValue: "Message sound",
          })}
          description={t("settings.notifications.audio.messageSound.description", {
            defaultValue: "Used for regular messages and direct messages.",
          })}
          value={messageSound.value}
          disabled={isLoading || !audioEnabled.value}
          previewing={previewingKey === "message"}
          onValueChange={(value) => {
            stopPreviewForSelectionChange();
            void messageSound.setValue(value);
          }}
          onPreview={() => void handlePreviewToggle("message", messageSound.value)}
        />

        <NotificationSoundSelectorRow
          kind="mention"
          label={t("settings.notifications.audio.mentionSound.title", {
            defaultValue: "Mention sound",
          })}
          description={t("settings.notifications.audio.mentionSound.description", {
            defaultValue: "Used only when you're mentioned.",
          })}
          value={mentionSound.value}
          disabled={isLoading || !audioEnabled.value}
          previewing={previewingKey === "mention"}
          onValueChange={(value) => {
            stopPreviewForSelectionChange();
            void mentionSound.setValue(value);
          }}
          onPreview={() => void handlePreviewToggle("mention", mentionSound.value)}
        />

        <NotificationSoundSelectorRow
          kind="call-incoming"
          label={t("settings.notifications.audio.incomingCallSound.title", {
            defaultValue: "Incoming call sound",
          })}
          description={t("settings.notifications.audio.incomingCallSound.description", {
            defaultValue: "Used for incoming direct call ringing.",
          })}
          value={incomingCallSound.value}
          disabled={isLoading || !audioEnabled.value}
          previewing={previewingKey === "call-incoming"}
          onValueChange={(value) => {
            stopPreviewForSelectionChange();
            void incomingCallSound.setValue(value);
          }}
          onPreview={() => void handlePreviewToggle("call-incoming", incomingCallSound.value)}
        />

        <NotificationSoundSelectorRow
          kind="call-outgoing"
          label={t("settings.notifications.audio.outgoingCallSound.title", {
            defaultValue: "Outgoing call sound",
          })}
          description={t("settings.notifications.audio.outgoingCallSound.description", {
            defaultValue: "Played while waiting for someone to answer a direct call.",
          })}
          value={outgoingCallSound.value}
          disabled={isLoading || !audioEnabled.value}
          previewing={previewingKey === "call-outgoing"}
          onValueChange={(value) => {
            stopPreviewForSelectionChange();
            void outgoingCallSound.setValue(value);
          }}
          onPreview={() => void handlePreviewToggle("call-outgoing", outgoingCallSound.value)}
        />
      </SettingsCard>
    </div>
  );
}
