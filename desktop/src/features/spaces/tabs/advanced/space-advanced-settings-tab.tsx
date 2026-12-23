import type { SpaceSettingsContext } from "../../context/space-settings-context";
import { SpaceAdvancedSettings } from "../../components/space-settings/space-advanced-settings";

export function SpaceAdvancedSettingsTab({
  close,
  reloadSettings,
  reloadSpaces,
  settings,
  space,
}: SpaceSettingsContext) {
  return (
    <SpaceAdvancedSettings
      reloadSettings={reloadSettings}
      reloadSpaces={reloadSpaces}
      close={close}
      space={space}
      settings={settings}
    />
  );
}
