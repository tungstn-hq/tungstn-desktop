import { useEffect, useRef } from "react";
import { CheckCircle2, Loader2, ShieldAlert } from "lucide-react";
import { toast } from "sonner";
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
import type { VerificationSession } from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { IncomingVerificationToast } from "./incoming-verification-toast";
import { useSecuritySetupStore } from "../setup/setup-store";
import {
  SasVerificationActions,
  SasVerificationView,
} from "./sas-verification-view";
import {
  type InteractiveVerificationState,
  canPerformVerificationAction,
  isVerificationTerminal,
  selectActiveVerificationSession,
  useVerificationStore,
  verificationSessionKey,
} from "../state/verification-store";

function incomingToastId(session: VerificationSession): string {
  return [
    "verification",
    session.client_id,
    session.flow.other_user_id,
    session.flow.flow_id,
  ].join(":");
}

function InteractiveVerificationContent({
  state,
  waitingFor,
  pending,
  error,
}: {
  state: InteractiveVerificationState;
  waitingFor: string;
  pending: boolean;
  error: string | null;
}) {
  const { t } = useTranslation();

  return (
    <div className="space-y-4">
      <SasVerificationView
        showActions={false}
        state={state}
        waitingFor={waitingFor}
        onCancel={null}
        onConfirm={null}
        onMismatch={null}
      />
      {error && (
        <p
          role="alert"
          className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {error}
        </p>
      )}
      {pending && (
        <p
          role="status"
          className="flex items-center justify-center gap-2 text-sm text-muted-foreground"
        >
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          {t("verification.action.pending", { defaultValue: "Updating verification…" })}
        </p>
      )}
    </div>
  );
}

function VerificationDialog({
  session,
  pending,
  error,
  onConfirm,
  onMismatch,
  onCancel,
  onDismiss,
}: {
  session: VerificationSession;
  pending: boolean;
  error: string | null;
  onConfirm: () => void;
  onMismatch: () => void;
  onCancel: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const terminal = isVerificationTerminal(session);
  const waitingFor = session.other_device_id ?? session.flow.other_user_id;
  const canCancel = canPerformVerificationAction(session, "cancel");
  const canConfirm = canPerformVerificationAction(session, "confirm");
  const canMismatch = canPerformVerificationAction(session, "mismatch");
  const failed = session.state.phase === "cancelled"
    || session.state.phase === "expired"
    || session.state.phase === "failed";

  let title: string = t("verification.dialog.title", {
    defaultValue: "Verify identity",
  });
  if (session.state.phase === "done") {
    title = t("settings.security.verification.complete.title", {
      defaultValue: "Verification Complete",
    });
  } else if (failed) {
    title = t("settings.security.verification.failed.title", {
      defaultValue: "Verification Failed",
    });
  }

  let terminalMessage = "";
  if (session.state.phase === "cancelled") {
    terminalMessage = session.state.cancellation.reason;
  } else if (session.state.phase === "expired") {
    terminalMessage = session.state.cancellation.reason
      || t("verification.expired", {
        defaultValue: "The verification request expired.",
      });
  } else if (session.state.phase === "failed") {
    terminalMessage = session.state.error;
  }
  const terminalActionLabel = session.state.phase === "done"
    ? t("common.actions.done", { defaultValue: "Done" })
    : t("common.actions.dismiss", { defaultValue: "Dismiss" });

  const handleOpenChange = (open: boolean) => {
    if (open || pending) return;
    if (terminal) {
      onDismiss();
    } else if (canPerformVerificationAction(session, "cancel")) {
      onCancel();
    }
  };

  return (
    <Dialog open onOpenChange={handleOpenChange}>
      <DialogContent
        className="max-w-lg p-0"
        onEscapeKeyDown={(event) => {
          if (pending) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (pending) event.preventDefault();
        }}
      >
        <DialogHeader className="mb-0 pb-0 pl-6 pr-12 pt-6">
          <DialogTitle className="text-2xl font-semibold">{title}</DialogTitle>
          <DialogDescription>
            {t("verification.dialog.description", {
              defaultValue: "Complete verification with {{userId}}.",
              userId: session.flow.other_user_id,
            })}
          </DialogDescription>
        </DialogHeader>

        <div className="px-6 py-6">
          {(session.state.phase === "requested"
            || session.state.phase === "ready"
            || session.state.phase === "comparing_emojis") && (
            <InteractiveVerificationContent
              state={session.state}
              waitingFor={waitingFor}
              pending={pending}
              error={error}
            />
          )}

          {session.state.phase === "done" && (
            <div className="flex flex-col items-center gap-4 py-6 text-center">
              <div className="flex h-20 w-20 items-center justify-center rounded-full bg-success/10">
                <CheckCircle2 className="h-10 w-10 text-success" aria-hidden="true" />
              </div>
              <p className="text-sm text-muted-foreground">
                {t("verification.complete", {
                  defaultValue: "Verification completed successfully.",
                })}
              </p>
            </div>
          )}

          {failed && (
            <div
              role="alert"
              className="flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm"
            >
              <ShieldAlert
                className="mt-0.5 h-5 w-5 shrink-0 text-destructive"
                aria-hidden="true"
              />
              <p>{terminalMessage}</p>
            </div>
          )}
        </div>

        {(terminal || canCancel || canConfirm || canMismatch) && (
          <DialogFooter variant="separated">
            {terminal && (
              <Button type="button" onClick={onDismiss}>
                {terminalActionLabel}
              </Button>
            )}
            {!terminal && (
              <SasVerificationActions
                disabled={pending}
                onCancel={canCancel ? onCancel : null}
                onConfirm={canConfirm ? onConfirm : null}
                onMismatch={canMismatch ? onMismatch : null}
              />
            )}
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function VerificationHost() {
  const clientId = useClientStore((state) => state.activeClientId);
  const setupOpen = useSecuritySetupStore((state) => state.request !== null);
  const session = useVerificationStore((state) =>
    setupOpen ? null : selectActiveVerificationSession(state, clientId)
  );
  const hydrate = useVerificationStore((state) => state.hydrate);
  const accept = useVerificationStore((state) => state.accept);
  const confirm = useVerificationStore((state) => state.confirm);
  const mismatch = useVerificationStore((state) => state.mismatch);
  const cancel = useVerificationStore((state) => state.cancel);
  const dismiss = useVerificationStore((state) => state.dismiss);
  const activeToastIdRef = useRef<string | null>(null);
  const actionKey = session
    ? verificationSessionKey(session.client_id, session.flow)
    : null;
  const pending = useVerificationStore((state) =>
    actionKey ? (state.pendingActions[actionKey] ?? false) : false
  );
  const error = useVerificationStore((state) =>
    actionKey ? (state.actionErrors[actionKey] ?? null) : null
  );
  const incomingRequested = session?.direction === "incoming"
    && session.state.phase === "requested";

  useEffect(() => {
    if (!clientId) return;
    void hydrate(clientId).catch(() => undefined);
  }, [clientId, hydrate]);

  useEffect(() => {
    if (!session || !incomingRequested) {
      if (activeToastIdRef.current) {
        toast.dismiss(activeToastIdRef.current);
        activeToastIdRef.current = null;
      }
      return;
    }

    const id = incomingToastId(session);
    if (activeToastIdRef.current && activeToastIdRef.current !== id) {
      toast.dismiss(activeToastIdRef.current);
    }
    activeToastIdRef.current = id;

    toast.custom(
      () => (
        <IncomingVerificationToast
          otherUserId={session.flow.other_user_id}
          pending={pending}
          error={error}
          canAccept={canPerformVerificationAction(session, "accept")}
          onAccept={() => {
            void accept(session.client_id, session.flow).catch(() => undefined);
          }}
          onDecline={() => {
            void cancel(session.client_id, session.flow)
              .then(() => dismiss(session.client_id, session.flow))
              .catch(() => undefined);
          }}
        />
      ),
      {
        id,
        duration: Infinity,
      },
    );
  }, [accept, cancel, dismiss, error, incomingRequested, pending, session]);

  useEffect(() => () => {
    if (activeToastIdRef.current) {
      toast.dismiss(activeToastIdRef.current);
    }
  }, []);

  if (!session || incomingRequested) return null;

  return (
    <VerificationDialog
      session={session}
      pending={pending}
      error={error}
      onConfirm={() => {
        void confirm(session.client_id, session.flow).catch(() => undefined);
      }}
      onMismatch={() => {
        void mismatch(session.client_id, session.flow).catch(() => undefined);
      }}
      onCancel={() => {
        void cancel(session.client_id, session.flow)
          .then(() => dismiss(session.client_id, session.flow))
          .catch(() => undefined);
      }}
      onDismiss={() => dismiss(session.client_id, session.flow)}
    />
  );
}
