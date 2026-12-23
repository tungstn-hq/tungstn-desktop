import { Ban, Check, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { RoomKnockRequests } from "@/core/types";
import { SettingsPanel, SettingsPanelHeading } from "@/shared/settings-shell";

export type KnockRequestAction = "accept" | "decline" | "ban";

interface RoomKnockRequestsSectionProps {
  actingUserId: string | null;
  knockRequests: RoomKnockRequests;
  onKnockAction: (userId: string, action: KnockRequestAction) => void;
  showHeading?: boolean;
}

export function RoomKnockRequestsSection({
  actingUserId,
  knockRequests,
  onKnockAction,
  showHeading = true,
}: RoomKnockRequestsSectionProps) {
  const { t } = useTranslation();

  if (knockRequests.requests.length === 0) return null;

  const list = (
    <ul className="space-y-1">
      {knockRequests.requests.map((request) => (
        <li
          key={request.event_id}
          className="flex min-w-0 flex-wrap items-center justify-between gap-3 py-2.5"
        >
          <div className="min-w-0 flex-1 basis-40">
            <div className="truncate text-sm font-medium text-foreground">
              {request.display_name ?? request.user_id}
            </div>
            <div className="truncate text-xs text-muted-foreground">{request.user_id}</div>
            {request.reason && (
              <div className="mt-1 line-clamp-2 text-xs text-muted-foreground">
                {request.reason}
              </div>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              size="icon"
              variant="ghost"
              disabled={!knockRequests.can_accept || actingUserId === request.user_id}
              aria-label={t("roomSettings.members.knockRequests.accept", {
                defaultValue: "Accept request",
              })}
              onClick={() => onKnockAction(request.user_id, "accept")}
            >
              <Check className="h-4 w-4" />
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              disabled={!knockRequests.can_decline || actingUserId === request.user_id}
              aria-label={t("roomSettings.members.knockRequests.decline", {
                defaultValue: "Decline request",
              })}
              onClick={() => onKnockAction(request.user_id, "decline")}
            >
              <X className="h-4 w-4" />
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              disabled={!knockRequests.can_ban || actingUserId === request.user_id}
              aria-label={t("roomSettings.members.knockRequests.ban", {
                defaultValue: "Ban requester",
              })}
              onClick={() => onKnockAction(request.user_id, "ban")}
            >
              <Ban className="h-4 w-4" />
            </Button>
          </div>
        </li>
      ))}
    </ul>
  );

  if (!showHeading) return list;

  return (
    <SettingsPanel
      heading={(
        <SettingsPanelHeading
          title={t("roomSettings.members.knockRequests.title", { defaultValue: "Access Requests" })}
        />
      )}
    >
      {list}
    </SettingsPanel>
  );
}
