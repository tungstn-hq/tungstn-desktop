import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ShieldOff, X } from "lucide-react";

import * as roomBridge from "@/core/bridge/rooms";
import { Button } from "@/components/ui/button";
import type { RoomSummary } from "@/core/types";

export interface InvitePreviewProps {
  room: RoomSummary;
  onAccepted?: () => void;
  onDeclined?: () => void;
}

export function InvitePreview({ room, onAccepted, onDeclined }: InvitePreviewProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState<"accept" | "decline" | "block" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const inviter = room.invite_sender_id;
  const isDm = room.is_direct;

  const title = isDm
    ? t("timeline.invite.dm.title", {
        defaultValue: "{{user}} invited you to chat",
        user: inviter ?? room.display_name,
      })
    : t("timeline.invite.room.title", {
        defaultValue: "You're invited to {{room}}",
        room: room.display_name,
      });

  const subtitle = isDm
    ? null
    : inviter
      ? t("timeline.invite.room.subtitle", {
          defaultValue: "Invited by {{user}}",
          user: inviter,
        })
      : null;

  const acceptLabel = isDm
    ? t("timeline.invite.dm.accept", { defaultValue: "Start chatting" })
    : t("timeline.invite.room.accept", { defaultValue: "Accept" });

  const run = async (action: "accept" | "decline" | "block") => {
    setBusy(action);
    setError(null);
    try {
      if (action === "accept") {
        await roomBridge.acceptInvite(room.client_id, room.room_id);
        onAccepted?.();
      } else {
        await roomBridge.declineInvite(room.client_id, room.room_id, action === "block");
        onDeclined?.();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-8">
      <div className="w-full max-w-md rounded-2xl border border-border bg-card p-6 text-center shadow-sm">
        <h2 className="text-lg font-semibold">{title}</h2>
        {subtitle && <p className="mt-1 text-sm text-muted-foreground">{subtitle}</p>}
        {room.topic && (
          <p className="mt-3 text-sm text-muted-foreground line-clamp-3">{room.topic}</p>
        )}

        {error && (
          <p className="mt-4 text-sm text-destructive" role="alert">
            {error}
          </p>
        )}

        <div className="mt-6 flex flex-col gap-2">
          <Button
            type="button"
            onClick={() => void run("accept")}
            disabled={busy !== null}
          >
            <Check className="h-4 w-4" />
            {acceptLabel}
          </Button>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              className="flex-1"
              onClick={() => void run("decline")}
              disabled={busy !== null}
            >
              <X className="h-4 w-4" />
              {t("timeline.invite.decline", { defaultValue: "Decline" })}
            </Button>
            <Button
              type="button"
              variant="destructive-outline"
              className="flex-1"
              onClick={() => void run("block")}
              disabled={busy !== null}
            >
              <ShieldOff className="h-4 w-4" />
              {t("timeline.invite.declineAndBlock", { defaultValue: "Decline & block" })}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
