import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { SettingsToggleRow } from "@/shared/settings-shell";
import {
  settingTargetId,
  translateSettingTitle,
  type ToggleSettingDefinition,
} from "@/features/settings/model/settings-registry";

interface PreferenceToggleRowProps {
  id?: string;
  setting: ToggleSettingDefinition;
  badge?: ReactNode;
  description?: string;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}

export function PreferenceToggleRow({
  id,
  setting,
  badge,
  description,
  checked,
  disabled,
  onCheckedChange,
}: PreferenceToggleRowProps) {
  const { t } = useTranslation();

  return (
    <SettingsToggleRow
      id={id}
      title={translateSettingTitle(t, setting)}
      badge={badge}
      description={description}
      checked={checked}
      disabled={disabled}
      onCheckedChange={onCheckedChange}
      data-setting-id={settingTargetId(setting)}
      tabIndex={-1}
    />
  );
}
