import { Ban, Check, Loader2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { SimpleTooltip } from "@/components/ui/tooltip";
import type { RoomKnockRequests } from "@/core/types";
import { SettingsPanel, SettingsPanelHeading } from "@/shared/settings-shell";
import { colorFor } from "@/shared/user-presentation";

export type KnockRequestAction = "accept" | "decline" | "ban";

interface RoomKnockRequestsSectionProps {
  actingAction?: KnockRequestAction | null;
  actingUserId: string | null;
  clientId?: string;
  knockRequests: RoomKnockRequests;
  onKnockAction: (userId: string, action: KnockRequestAction) => void;
  showHeading?: boolean;
}

export function RoomKnockRequestsSection({
  actingAction = null,
  actingUserId,
  clientId,
  knockRequests,
  onKnockAction,
  showHeading = true,
}: RoomKnockRequestsSectionProps) {
  const { t } = useTranslation();

  if (knockRequests.requests.length === 0) return null;

  const isReadOnly =
    !knockRequests.can_accept && !knockRequests.can_decline && !knockRequests.can_ban;
  const acceptLabel = t("roomSettings.members.knockRequests.accept", {
    defaultValue: "Accept request",
  });
  const declineLabel = t("roomSettings.members.knockRequests.decline", {
    defaultValue: "Decline request",
  });
  const banLabel = t("roomSettings.members.knockRequests.ban", {
    defaultValue: "Ban requester",
  });

  const content = (
    <div className="space-y-3">
      {isReadOnly && (
        <p className="text-sm text-muted-foreground">
          {t("roomSettings.members.knockRequests.readOnly", {
            defaultValue:
              "You can view pending access requests, but you need permission to invite, kick, or ban members to act on them.",
          })}
        </p>
      )}
      <ul className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border/70 bg-card">
        {knockRequests.requests.map((request) => {
          const trimmedDisplayName = request.display_name?.trim() || null;
          const displayName = trimmedDisplayName ?? request.user_id;
          const showMatrixId = Boolean(
            trimmedDisplayName && trimmedDisplayName !== request.user_id,
          );
          const reason = request.reason?.trim() ? request.reason : null;
          const isActingRow = actingUserId === request.user_id;
          const isAnyActing = actingUserId !== null;
          return (
            <li
              key={request.event_id}
              className="flex min-w-0 flex-wrap items-center justify-between gap-3 px-4 py-3"
            >
              <div className="flex min-w-0 flex-1 basis-48 items-start gap-3">
                <Avatar
                  clientId={clientId}
                  userId={request.user_id}
                  src={request.avatar_url}
                  fallback={displayName}
                  fallbackColor={colorFor(request.user_id)}
                  alt={displayName}
                  size="md"
                  className="mt-0.5 shrink-0"
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-foreground">
                    {displayName}
                  </div>
                  {showMatrixId && (
                    <div className="truncate text-xs text-muted-foreground">
                      {request.user_id}
                    </div>
                  )}
                  {reason && (
                    <div className="mt-1 line-clamp-2 wrap-anywhere text-xs text-muted-foreground">
                      {reason}
                    </div>
                  )}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <SimpleTooltip content={acceptLabel}>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    disabled={!knockRequests.can_accept || isAnyActing}
                    aria-label={acceptLabel}
                    onClick={() => onKnockAction(request.user_id, "accept")}
                  >
                    {isActingRow && actingAction === "accept" ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Check className="h-4 w-4" />
                    )}
                  </Button>
                </SimpleTooltip>
                <SimpleTooltip content={declineLabel}>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    disabled={!knockRequests.can_decline || isAnyActing}
                    aria-label={declineLabel}
                    onClick={() => onKnockAction(request.user_id, "decline")}
                  >
                    {isActingRow && actingAction === "decline" ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <X className="h-4 w-4" />
                    )}
                  </Button>
                </SimpleTooltip>
                <SimpleTooltip content={banLabel}>
                  <Button
                    type="button"
                    size="icon"
                    variant="destructive-ghost"
                    disabled={!knockRequests.can_ban || isAnyActing}
                    aria-label={banLabel}
                    onClick={() => onKnockAction(request.user_id, "ban")}
                  >
                    {isActingRow && actingAction === "ban" ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Ban className="h-4 w-4" />
                    )}
                  </Button>
                </SimpleTooltip>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );

  if (!showHeading) return content;

  return (
    <SettingsPanel
      heading={(
        <SettingsPanelHeading
          title={t("roomSettings.members.knockRequests.title", { defaultValue: "Access Requests" })}
        />
      )}
    >
      {content}
    </SettingsPanel>
  );
}
