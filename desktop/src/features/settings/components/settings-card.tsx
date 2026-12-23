import type { ReactNode } from "react";
import { SettingsPanel } from "@/shared/settings-shell";
import type { SettingDefinition } from "@/features/settings/model/settings-registry";
import { SettingsSectionHeader } from "./settings-section-header";

interface SettingsCardProps {
  setting: SettingDefinition;
  description: string;
  children: ReactNode;
}

export function SettingsCard({ setting, description, children }: SettingsCardProps) {
  return (
    <SettingsPanel heading={<SettingsSectionHeader setting={setting} description={description} />}>
      {children}
    </SettingsPanel>
  );
}
