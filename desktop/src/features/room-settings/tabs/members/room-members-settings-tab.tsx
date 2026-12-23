import type { RoomSettingsContext } from "../../context/room-settings-context";
import { MembersSettings } from "../../components/room-settings/room-members-settings";

export function RoomMembersSettingsTab(context: RoomSettingsContext) {
  return (
    <MembersSettings
      canInvite={context.permissions?.can_invite ?? false}
      canKick={context.permissions?.can_kick}
      pendingAccessRequestCount={context.knockRequests?.requests.length ?? 0}
    />
  );
}
