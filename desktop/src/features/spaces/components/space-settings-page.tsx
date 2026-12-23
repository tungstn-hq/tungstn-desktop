import { RoomPeopleProvider } from "@/features/room-settings";
import { useTranslation } from "react-i18next";
import type { SpaceSummary } from "@/core/types";
import { SettingsSurface } from "@/shared/settings-shell";
import { useSpaceSettingsContext } from "../context/use-space-settings-context";
import { spaceSettingsTabs } from "../registry";
import { ErrorNotice, LoadingNotice } from "./space-settings/space-settings-shared";

interface SpaceSettingsPageProps {
  space: SpaceSummary;
  onClose: () => void;
}

export function SpaceSettingsPage({ space, onClose }: SpaceSettingsPageProps) {
  const { t } = useTranslation();
  const context = useSpaceSettingsContext(space, onClose);
  const title = t("spaceSettings.title", { defaultValue: "Space Settings" });

  return (
    <RoomPeopleProvider
      clientId={space.client_id}
      roomId={space.space_id}
      kind="space"
      name={space.display_name}
      onPermissionsChanged={async () => {
        await Promise.all([
          context.reloadSettings(),
          context.reloadSpaces(),
          context.reloadKnockRequests(),
        ]);
      }}
    >
      <SettingsSurface
        beforePanel={(
          <>
            {context.settingsError && <ErrorNotice message={context.settingsError} />}
            {context.isLoadingSettings && !context.settings && <LoadingNotice />}
          </>
        )}
        categoryLabel={space.display_name}
        context={context}
        defaultTabId="general"
        onBack={onClose}
        tabs={spaceSettingsTabs}
        title={title}
      />
    </RoomPeopleProvider>
  );
}
