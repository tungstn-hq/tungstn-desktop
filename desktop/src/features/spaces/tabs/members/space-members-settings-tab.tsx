import { MembersSettings } from "@/features/room-settings";
import type { SpaceSettingsContext } from "../../context/space-settings-context";

export function SpaceMembersSettingsTab({ settings }: SpaceSettingsContext) {
  return <MembersSettings canInvite={settings?.permissions.can_invite ?? false} />;
}
