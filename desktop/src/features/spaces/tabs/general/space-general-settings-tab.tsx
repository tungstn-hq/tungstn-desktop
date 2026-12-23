import type { SpaceSettingsContext } from "../../context/space-settings-context";
import { colorForSpaceId } from "../../model/space-settings";
import { SpaceGeneralSettings } from "../../components/space-settings/space-general-settings";

export function SpaceGeneralSettingsTab({
  close,
  reloadSettings,
  settings,
  space,
}: SpaceSettingsContext) {
  return (
    <SpaceGeneralSettings
      space={space}
      settings={settings}
      heroColor={colorForSpaceId(space.space_id)}
      onClose={close}
      onReloadSettings={reloadSettings}
    />
  );
}

