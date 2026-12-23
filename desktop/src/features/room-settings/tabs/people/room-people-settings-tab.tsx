import { useState } from "react";
import { useTranslation } from "react-i18next";
import * as roomBridge from "@/core/bridge/rooms";
import type { RoomSettingsContext } from "../../context/room-settings-context";
import {
  RoomKnockRequestsSection,
  type KnockRequestAction,
} from "../../components/room-settings/room-knock-requests-section";

export function RoomPeopleSettingsTab({
  isLoadingKnockRequests,
  knockRequests,
  knockRequestsError,
  reloadKnockRequests,
  reloadRoom,
  room,
}: RoomSettingsContext) {
  const { t } = useTranslation();
  const [actingUserId, setActingUserId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleKnockAction = async (
    userId: string,
    action: KnockRequestAction,
  ) => {
    setActingUserId(userId);
    setError(null);
    try {
      if (action === "accept") {
        await roomBridge.acceptKnockRequest(room.client_id, room.room_id, userId);
        await reloadRoom();
      } else if (action === "decline") {
        await roomBridge.declineKnockRequest(room.client_id, room.room_id, userId);
      } else {
        await roomBridge.banKnockRequest(room.client_id, room.room_id, userId);
      }
      await reloadKnockRequests();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setActingUserId(null);
    }
  };

  return (
    <div className="space-y-6">
      {isLoadingKnockRequests && !knockRequests && (
        <p className="text-sm text-muted-foreground">
          {t("roomSettings.people.loading", { defaultValue: "Loading access requests..." })}
        </p>
      )}

      {(error || knockRequestsError) && (
        <div className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error ?? knockRequestsError}
        </div>
      )}

      {knockRequests && knockRequests.requests.length > 0 && (
        <RoomKnockRequestsSection
          actingUserId={actingUserId}
          knockRequests={knockRequests}
          onKnockAction={(userId, action) => void handleKnockAction(userId, action)}
          showHeading={false}
        />
      )}

      {knockRequests && knockRequests.requests.length === 0 && (
        <p className="text-sm text-muted-foreground">
          {t("roomSettings.people.empty", {
            defaultValue: "There are no pending access requests.",
          })}
        </p>
      )}
    </div>
  );
}
