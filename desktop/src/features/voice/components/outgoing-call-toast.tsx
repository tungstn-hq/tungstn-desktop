import { useUserContextMenu } from "@/components/user-context-menu";
import { useEffect, useRef } from "react";
import { PhoneCall, PhoneOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { useVoiceStore, type OutgoingCallRing } from "../state/voice-store";

function outgoingCallToastId(call: OutgoingCallRing): string {
  return `outgoing-call:${call.clientId}:${call.roomId}:${call.notificationEventId}`;
}

function toastDuration(call: OutgoingCallRing): number {
  return Math.max(1_000, call.expiresAt - Date.now());
}

function OutgoingCallToast({
  call,
  onCancel,
}: {
  call: OutgoingCallRing;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const targetName = call.targetDisplayName.trim() || call.directTargetUserId;
  const onUserContextMenu = useUserContextMenu(call.clientId, call.directTargetUserId, targetName, call.roomId);
  const subtitle = call.roomDisplayName?.trim() || t("voice.incoming.voiceCall", {
    defaultValue: "Voice call",
  });

  return (
    <div className="flex w-[min(360px,calc(100vw-2rem))] items-center gap-3 rounded-lg border border-border bg-popover p-3 text-popover-foreground shadow-lg">
      <Avatar
        userId={call.directTargetUserId}
        roomId={call.roomId}
        src={call.targetAvatarUrl}
        alt={targetName}
        fallback={targetName}
        clientId={call.clientId}
        size="lg"
      />
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-1.5 truncate text-sm font-semibold">
          <PhoneCall className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span onContextMenu={onUserContextMenu} className="truncate">
            {t("voice.outgoing.calling", {
              defaultValue: "Calling {{name}}",
              name: targetName,
            })}
          </span>
        </p>
        <p className="truncate text-xs text-muted-foreground">{subtitle}</p>
      </div>
      <Button
        type="button"
        variant="destructive-outline"
        size="sm"
        className="h-8 shrink-0 px-2 text-xs"
        onClick={onCancel}
      >
        <PhoneOff className="h-3.5 w-3.5" aria-hidden="true" />
        {t("voice.outgoing.actions.cancel", { defaultValue: "Cancel" })}
      </Button>
    </div>
  );
}

export function OutgoingCallToastListener() {
  const call = useVoiceStore((state) => state.outgoingCall);
  const leaveCall = useVoiceStore((state) => state.leaveCall);
  const activeToastIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!call) {
      if (activeToastIdRef.current) {
        toast.dismiss(activeToastIdRef.current);
        activeToastIdRef.current = null;
      }
      return;
    }

    const id = outgoingCallToastId(call);
    if (activeToastIdRef.current && activeToastIdRef.current !== id) {
      toast.dismiss(activeToastIdRef.current);
    }
    activeToastIdRef.current = id;

    toast.custom(
      () => (
        <OutgoingCallToast
          call={call}
          onCancel={() => {
            toast.dismiss(id);
            void leaveCall();
          }}
        />
      ),
      {
        id,
        duration: toastDuration(call),
      },
    );
  }, [call, leaveCall]);

  return null;
}
