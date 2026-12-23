import { useTranslation } from "react-i18next";
import type { RoomSettingsContext } from "../../context/room-settings-context";
import { MembersSettings } from "../../components/room-settings/room-members-settings";
import { RoomPeopleSettingsTab } from "../people/room-people-settings-tab";

export function RoomMembersSettingsTab(context: RoomSettingsContext) {
  const { t } = useTranslation();
  return (
    <MembersSettings canInvite={context.permissions?.can_invite ?? false}>
      {Boolean(context.knockRequests?.requests.length) && (
        <section className="space-y-3">
          <h4 className="text-lg font-semibold">{t("roomSettings.members.knockRequests.title", { defaultValue: "Access Requests" })}</h4>
          <RoomPeopleSettingsTab {...context} />
        </section>
      )}
    </MembersSettings>
  );
}
