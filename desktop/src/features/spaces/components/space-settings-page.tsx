import { RoomPeopleProvider } from "@/features/room-settings";
import { useTranslation } from "react-i18next";
import { Avatar } from "@/components/ui/avatar";
import type { SpaceSummary } from "@/core/types";
import { SettingsSurface } from "@/shared/settings-shell";
import { spaceAddress } from "@/lib/matrix-address";
import { useSpaceSettingsContext } from "../context/use-space-settings-context";
import { colorForSpaceId } from "../model/space-settings";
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
  const heroColor = colorForSpaceId(space.space_id);

  return (
    <RoomPeopleProvider
      clientId={space.client_id}
      roomId={space.space_id}
      kind="space"
      name={space.display_name}
      onPermissionsChanged={async () => {
        await Promise.all([context.reloadSettings(), context.reloadSpaces()]);
      }}
    >
      <SettingsSurface
        beforePanel={(
          <>
            {context.settingsError && <ErrorNotice message={context.settingsError} />}
            {context.isLoadingSettings && !context.settings && <LoadingNotice />}
          </>
        )}
        categoryDetails={(
          <div className="flex items-center gap-3 px-2 py-1">
            <Avatar
              src={space.avatar_url}
              alt={space.display_name}
              fallback={space.display_name}
              fallbackColor={heroColor}
              clientId={space.client_id}
              size="md"
              shape="square"
              className="rounded-[36%]"
            />
            <div className="min-w-0 truncate text-xs text-muted-foreground">
              {spaceAddress(space)}
            </div>
          </div>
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
