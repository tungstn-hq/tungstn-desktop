import { Play, Square } from "lucide-react";
import { useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SettingsControlRow } from "@/shared/settings-shell";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  CUSTOM_SOUND_SENTINEL,
  getSoundOptionsForKind,
  normalizeNotificationSoundValue,
  selectCustomSound,
  soundLabelForValue,
  type NotificationAudioKind,
  type SoundPreferenceValue,
} from "../audio/notification-sounds";

interface NotificationSoundSelectorRowProps {
  label: string;
  description: string;
  icon?: ReactNode;
  kind: NotificationAudioKind;
  value: SoundPreferenceValue;
  disabled?: boolean;
  previewing: boolean;
  onValueChange: (value: SoundPreferenceValue) => void;
  onPreview: () => void;
}

export function NotificationSoundSelectorRow({
  label,
  description,
  icon,
  kind,
  value,
  disabled,
  previewing,
  onValueChange,
  onPreview,
}: NotificationSoundSelectorRowProps) {
  const { t } = useTranslation();
  const selectId = useId();
  const normalizedValue = normalizeNotificationSoundValue(value, kind);
  const displayLabel = soundLabelForValue(normalizedValue);
  const options = getSoundOptionsForKind(kind);

  return (
    <SettingsControlRow
      title={icon ? <span className="flex items-center gap-2">{icon}{label}</span> : label}
      description={description}
      htmlFor={selectId}
    >
      <div className="flex items-center gap-2">
        <Select
          value={normalizedValue}
          disabled={disabled}
          onValueChange={(nextValue) => {
            if (nextValue !== CUSTOM_SOUND_SENTINEL) {
              onValueChange(nextValue as SoundPreferenceValue);
              return;
            }

            void (async () => {
              const selected = await selectCustomSound();
              if (selected) onValueChange(selected);
            })();
          }}
        >
          <SelectTrigger id={selectId} aria-describedby={`${selectId}-description`} className="min-w-0 flex-1">
            <SelectValue
              placeholder={t("settings.notifications.audio.chooseSound", {
                defaultValue: "Choose a sound",
              })}
            />
          </SelectTrigger>
          <SelectContent>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
            {!options.some((option) => option.value === normalizedValue) ? (
              <SelectItem value={normalizedValue}>
                {t("settings.notifications.audio.customSound", {
                  defaultValue: "Custom: {{label}}",
                  label: displayLabel,
                })}
              </SelectItem>
            ) : null}
            <SelectItem value={CUSTOM_SOUND_SENTINEL}>
              {t("settings.notifications.audio.selectCustom", { defaultValue: "Select custom..." })}
            </SelectItem>
          </SelectContent>
        </Select>

        <Button
          type="button"
          variant="outline"
          disabled={disabled}
          onClick={onPreview}
          className="shrink-0 sm:w-28"
        >
          {previewing ? (
            <Square className="h-4 w-4 fill-current" />
          ) : (
            <Play className="h-4 w-4" />
          )}
          {previewing
            ? t("common.actions.stop", { defaultValue: "Stop" })
            : t("common.actions.preview", { defaultValue: "Preview" })}
        </Button>
      </div>

      {!options.some((option) => option.value === normalizedValue) ? (
        <p className="mt-2 break-words text-xs text-muted-foreground">
          {t("settings.notifications.audio.selectedCustomFile", {
            defaultValue: "Selected custom file: {{label}}",
            label: displayLabel,
          })}
        </p>
      ) : null}
    </SettingsControlRow>
  );
}
