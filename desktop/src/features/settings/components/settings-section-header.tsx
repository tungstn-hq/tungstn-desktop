import { useTranslation } from "react-i18next";
import { SettingsPanelHeading } from "@/shared/settings-shell";
import {
  settingTargetId,
  translateSettingTitle,
  type SettingDefinition,
} from "@/features/settings/model/settings-registry";

interface SettingsSectionHeaderProps {
  setting: SettingDefinition;
  description?: string;
}

export function SettingsSectionHeader({ setting, description }: SettingsSectionHeaderProps) {
  const { t } = useTranslation();

  return (
    <div
      className="min-w-0 rounded-lg outline-none transition-[box-shadow] data-[setting-focused=true]:ring-2 data-[setting-focused=true]:ring-ring/40"
      data-setting-id={settingTargetId(setting)}
      tabIndex={-1}
    >
      <SettingsPanelHeading title={translateSettingTitle(t, setting)} description={description} />
    </div>
  );
}
