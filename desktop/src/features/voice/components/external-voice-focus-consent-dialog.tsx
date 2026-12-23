import { ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { localPart } from "@/shared/user-presentation";
import { useRoomStore } from "@/stores/room-store";
import { useVoiceStore } from "../state/voice-store";

export function ExternalVoiceFocusConsentDialog() {
  const { t } = useTranslation();
  const pendingConsent = useVoiceStore((state) => state.pendingFocusConsent);
  const approveExternalFocus = useVoiceStore((state) => state.approveExternalFocus);
  const cancelExternalFocusConsent = useVoiceStore(
    (state) => state.cancelExternalFocusConsent,
  );
  const room = useRoomStore((state) =>
    pendingConsent
      ? state.rooms.find(
          (entry) =>
            entry.client_id === pendingConsent.clientId
            && entry.room_id === pendingConsent.roomId,
        )
      : undefined,
  );

  if (!pendingConsent) return null;

  const roomName = room?.display_name ?? localPart(pendingConsent.roomId);
  const showFullUrl = pendingConsent.focusUrl !== pendingConsent.focusOrigin;
  const isSubscriberConsent = pendingConsent.kind === "subscriber";

  const sourceDescription = (() => {
    if (isSubscriberConsent) {
      if (pendingConsent.sourceUserId) {
        return t("voice.externalFocus.sourceSubscriberMember", {
          room: roomName,
          userId: pendingConsent.sourceUserId,
          defaultValue:
            "{{userId}} joined {{room}} from an external voice server. Connect to hear and see them.",
        });
      }
      return t("voice.externalFocus.sourceSubscriberCall", {
        room: roomName,
        defaultValue:
          "Another participant joined {{room}} from an external voice server. Connect to hear and see them.",
      });
    }
    if (pendingConsent.source === "active_call_member") {
      if (pendingConsent.sourceUserId) {
        return t("voice.externalFocus.sourceActiveMember", {
          room: roomName,
          userId: pendingConsent.sourceUserId,
          defaultValue:
            "Joining {{room}} connects to the active call hosted on an external voice server (used by {{userId}}).",
        });
      }
      return t("voice.externalFocus.sourceActiveCall", {
        room: roomName,
        defaultValue:
          "Joining {{room}} connects to the active call hosted on an external voice server.",
      });
    }
    return t("voice.externalFocus.sourceGeneric", {
      room: roomName,
      defaultValue:
        "Joining {{room}} connects to an external voice server outside your homeserver.",
    });
  })();

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) cancelExternalFocusConsent();
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-warning/15 text-warning">
              <ShieldAlert className="h-5 w-5" aria-hidden="true" />
            </div>
            <DialogTitle>
              {t("voice.externalFocus.title", {
                defaultValue: "Connect to external voice server?",
              })}
            </DialogTitle>
          </div>
          <DialogDescription className="pt-1">
            {sourceDescription}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-sm">
          <div className="rounded-lg border border-border bg-muted/40 px-3 py-2.5">
            <div className="text-xs font-medium text-muted-foreground">
              {t("voice.externalFocus.serverOriginLabel", {
                defaultValue: "Voice server origin",
              })}
            </div>
            <div
              data-testid="external-voice-focus-origin"
              className="mt-1 break-all font-mono text-xs text-foreground"
            >
              {pendingConsent.focusOrigin}
            </div>
            {showFullUrl && (
              <div className="mt-1 break-all font-mono text-[11px] text-muted-foreground">
                {pendingConsent.focusUrl}
              </div>
            )}
          </div>

          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("voice.externalFocus.openIdWarning", {
              defaultValue:
                "To verify your Matrix account, Tungstn will send a short-lived OpenID identity token to this voice server. Only continue if you trust this server.",
            })}
          </p>
        </div>

        <DialogFooter className="mt-6">
          <Button
            type="button"
            variant="outline"
            className="h-auto min-h-9 whitespace-normal"
            onClick={cancelExternalFocusConsent}
          >
            {t("common.actions.cancel", { defaultValue: "Cancel" })}
          </Button>
          <Button
            type="button"
            variant="secondary"
            className="h-auto min-h-9 whitespace-normal"
            onClick={() => approveExternalFocus(true)}
          >
            {isSubscriberConsent
              ? t("voice.externalFocus.alwaysTrustConnect", {
                  defaultValue: "Always trust & connect",
                })
              : t("voice.externalFocus.alwaysTrust", {
                  defaultValue: "Always trust & join",
                })}
          </Button>
          <Button
            type="button"
            className="h-auto min-h-9 whitespace-normal"
            onClick={() => approveExternalFocus(false)}
          >
            {isSubscriberConsent
              ? t("voice.externalFocus.connectOnce", {
                  defaultValue: "Connect once",
                })
              : t("voice.externalFocus.joinOnce", {
                  defaultValue: "Join once",
                })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
