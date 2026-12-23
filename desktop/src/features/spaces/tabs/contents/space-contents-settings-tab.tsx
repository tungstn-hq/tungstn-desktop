import type { SpaceSettingsContext } from "../../context/space-settings-context";
import { SpaceContentsSettings } from "../../components/space-settings/space-contents-settings";

export function SpaceContentsSettingsTab({
  settings,
  space,
}: SpaceSettingsContext) {
  return (
    <SpaceContentsSettings
      space={space}
      settings={settings}
    />
  );
}
