import type { SpaceSettingsContext } from "../../context/space-settings-context";
import { SpaceVisibilitySettings } from "../../components/space-settings/space-visibility-settings";

export function SpaceAccessSettingsTab({
  reloadSettings,
  settings,
  space,
}: SpaceSettingsContext) {
  return (
    <SpaceVisibilitySettings
      space={space}
      settings={settings}
      onReloadSettings={reloadSettings}
    />
  );
}

