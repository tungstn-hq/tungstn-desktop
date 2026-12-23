import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import * as roomBridge from "@/core/bridge/rooms";
import type { RoomKnockRequests } from "@/core/types";
import { useOptionalRoomPeople } from "../../context/room-people-context";
import {
  RoomKnockRequestsSection,
  type KnockRequestAction,
} from "./room-knock-requests-section";

export interface KnockRequestsPanelProps {
  clientId: string;
  isLoadingKnockRequests: boolean;
  knockRequests: RoomKnockRequests | null;
  knockRequestsError: string | null;
  onAccepted?: () => Promise<void>;
  onBanned?: () => Promise<void>;
  onDeclined?: () => Promise<void>;
  onReloadKnockRequests: () => Promise<void>;
  roomId: string;
  showHeading?: boolean;
}

export function KnockRequestsPanel({
  clientId,
  isLoadingKnockRequests,
  knockRequests,
  knockRequestsError,
  onAccepted,
  onBanned,
  onDeclined,
  onReloadKnockRequests,
  roomId,
  showHeading = true,
}: KnockRequestsPanelProps) {
  const { t } = useTranslation();
  const people = useOptionalRoomPeople();
  const [actingState, setActingState] = useState<{
    userId: string;
    action: KnockRequestAction;
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    setActionError(null);
    setActingState(null);
  }, [clientId, roomId]);

  const handleKnockAction = async (
    userId: string,
    action: KnockRequestAction,
  ) => {
    setActingState({ userId, action });
    setActionError(null);
    try {
      let postActionCallback: (() => Promise<void>) | undefined;
      if (action === "accept") {
        await roomBridge.acceptKnockRequest(clientId, roomId, userId);
        postActionCallback = onAccepted;
      } else if (action === "decline") {
        await roomBridge.declineKnockRequest(clientId, roomId, userId);
        postActionCallback = onDeclined;
      } else {
        await roomBridge.banKnockRequest(clientId, roomId, userId);
        postActionCallback = onBanned;
      }
      const results = await Promise.allSettled([
        postActionCallback?.() ?? Promise.resolve(),
        people?.reloadPeople() ?? Promise.resolve(),
        onReloadKnockRequests(),
      ]);
      const firstRejected = results.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (firstRejected) {
        setActionError(
          firstRejected.reason instanceof Error
            ? firstRejected.reason.message
            : String(firstRejected.reason),
        );
      }
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setActingState(null);
    }
  };

  const showRetry = Boolean(knockRequestsError && !knockRequests);
  const errorMessage = showRetry ? knockRequestsError : (actionError ?? knockRequestsError);

  return (
    <div className="space-y-6">
      {isLoadingKnockRequests && !knockRequests && !knockRequestsError && (
        <p className="text-sm text-muted-foreground">
          {t("roomSettings.people.loading", { defaultValue: "Loading access requests..." })}
        </p>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          <span className="min-w-0 wrap-anywhere">{errorMessage}</span>
          {showRetry && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isLoadingKnockRequests}
              onClick={() => {
                setActionError(null);
                void onReloadKnockRequests();
              }}
            >
              {t("common.actions.retry", { defaultValue: "Retry" })}
            </Button>
          )}
        </div>
      )}

      {knockRequests && knockRequests.requests.length > 0 && (
        <RoomKnockRequestsSection
          actingAction={actingState?.action ?? null}
          actingUserId={actingState?.userId ?? null}
          clientId={clientId}
          knockRequests={knockRequests}
          onKnockAction={(userId, action) => void handleKnockAction(userId, action)}
          showHeading={showHeading}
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
