import { MembersSettings } from "@/features/room-settings";
import type { SpaceSettingsContext } from "../../context/space-settings-context";

export function SpaceMembersSettingsTab({
  settings,
  knockRequests,
}: SpaceSettingsContext) {
  return (
    <MembersSettings
      canInvite={settings?.permissions.can_invite ?? false}
      canKick={settings?.permissions.can_kick}
      pendingAccessRequestCount={knockRequests?.requests.length ?? 0}
    />
  );
}
