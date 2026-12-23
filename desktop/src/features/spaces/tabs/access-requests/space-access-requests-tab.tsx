import { KnockRequestsPanel } from "@/features/room-settings";
import type { SpaceSettingsContext } from "../../context/space-settings-context";

export function SpaceAccessRequestsTab({
  isLoadingKnockRequests,
  knockRequests,
  knockRequestsError,
  reloadKnockRequests,
  reloadSettings,
  reloadSpaces,
  space,
}: SpaceSettingsContext) {
  return (
    <KnockRequestsPanel
      clientId={space.client_id}
      roomId={space.space_id}
      knockRequests={knockRequests}
      knockRequestsError={knockRequestsError}
      isLoadingKnockRequests={isLoadingKnockRequests}
      onReloadKnockRequests={reloadKnockRequests}
      onAccepted={async () => {
        await Promise.all([reloadSpaces(), reloadSettings()]);
      }}
      showHeading={false}
    />
  );
}
