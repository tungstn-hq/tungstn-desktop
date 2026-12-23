import { useUserContextMenu } from "@/components/user-context-menu";
import { useEffect, useRef } from "react";
import { Phone, PhoneOff, Video } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { useRtcCallStore, type RtcCallSession } from "../state/rtc-call-store";

function incomingCallToastId(call: RtcCallSession): string {
  return `incoming-call:${call.clientId}:${call.roomId}:${call.notificationEventId ?? "membership"}`;
}

function toastDuration(call: RtcCallSession): number {
  if (!call.expiresAt) return 30_000;
  return Math.max(1_000, call.expiresAt - Date.now());
}

function IncomingCallToast({
  call,
  onAccept,
  onDecline,
}: {
  call: RtcCallSession;
  onAccept: () => void;
  onDecline: () => void;
}) {
  const { t } = useTranslation();
  const callerName = call.callerDisplayName.trim() || call.callerId;
  const onUserContextMenu = useUserContextMenu(call.clientId, call.callerId, callerName, call.roomId);
  const isVideoCall = call.callIntent === "Video";
  const subtitle = call.roomDisplayName?.trim() || (
    isVideoCall
      ? t("voice.incoming.videoCall", { defaultValue: "Video call" })
      : t("voice.incoming.voiceCall", { defaultValue: "Voice call" })
  );
  const CallBadgeIcon = isVideoCall ? Video : Phone;

  return (
    <div className="incoming-call-toast relative flex w-[min(400px,calc(100vw-2rem))] items-center gap-3 overflow-hidden rounded-lg border border-success/50 bg-popover p-4 pl-5 text-popover-foreground shadow-2xl">
      <div className="absolute inset-y-0 left-0 w-1 bg-success" aria-hidden="true" />
      <div className="relative shrink-0">
        <Avatar
          userId={call.callerId}
          roomId={call.roomId}
          src={call.callerAvatarUrl}
          alt={callerName}
          fallback={callerName}
          clientId={call.clientId}
          size="lg"
        />
        <span className="incoming-call-toast-badge absolute -right-1 -bottom-1 flex h-5 w-5 items-center justify-center rounded-full bg-success text-success-foreground ring-2 ring-popover">
          <CallBadgeIcon className="h-3 w-3" aria-hidden="true" />
        </span>
      </div>
      <div className="min-w-0 flex-1">
        <p onContextMenu={onUserContextMenu} className="truncate text-sm font-semibold">{callerName}</p>
        <p className="truncate text-xs text-muted-foreground">{subtitle}</p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Button
          type="button"
          variant="destructive-outline"
          size="sm"
          className="h-8 px-2 text-xs"
          onClick={onDecline}
        >
          <PhoneOff className="h-3.5 w-3.5" aria-hidden="true" />
          {t("voice.incoming.actions.decline", { defaultValue: "Decline" })}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="default"
          className="h-8 px-2 text-xs"
          onClick={onAccept}
        >
          <Phone className="h-3.5 w-3.5" aria-hidden="true" />
          {t("voice.incoming.actions.accept", { defaultValue: "Accept" })}
        </Button>
      </div>
    </div>
  );
}

export function IncomingCallToastListener() {
  const call = useRtcCallStore((state) => state.call);
  const acceptCall = useRtcCallStore((state) => state.acceptCall);
  const rejectCall = useRtcCallStore((state) => state.rejectCall);
  const activeToastIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!call) {
      if (activeToastIdRef.current) {
        toast.dismiss(activeToastIdRef.current);
        activeToastIdRef.current = null;
      }
      return;
    }

    const id = incomingCallToastId(call);
    if (activeToastIdRef.current && activeToastIdRef.current !== id) {
      toast.dismiss(activeToastIdRef.current);
    }
    activeToastIdRef.current = id;

    toast.custom(
      () => (
        <IncomingCallToast
          call={call}
          onAccept={() => {
            toast.dismiss(id);
            void acceptCall();
          }}
          onDecline={() => {
            toast.dismiss(id);
            void rejectCall();
          }}
        />
      ),
      {
        id,
        duration: toastDuration(call),
      },
    );
  }, [acceptCall, call, rejectCall]);

  return null;
}
