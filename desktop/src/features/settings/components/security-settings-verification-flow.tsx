import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, ShieldCheck, XCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { StatusPanel } from "@/components/ui/status-panel";
import type { VerificationFlowRef } from "@/core/types";
import {
  SasVerificationView,
  canPerformVerificationAction,
  selectVerificationSession,
  useVerificationStore,
  verificationSessionKey,
} from "@/features/verification";

interface SecuritySettingsVerificationFlowProps {
  clientId: string;
  flow: VerificationFlowRef;
  deviceId: string | null;
  isCurrent: () => boolean;
  onComplete: () => void;
  onCancel: () => void;
}

export function SecuritySettingsVerificationFlow({
  clientId,
  flow,
  deviceId,
  isCurrent,
  onComplete,
  onCancel,
}: SecuritySettingsVerificationFlowProps) {
  const { t } = useTranslation();
  const session = useVerificationStore((state) =>
    selectVerificationSession(state, clientId, flow)
  );
  const hydrate = useVerificationStore((state) => state.hydrate);
  const confirm = useVerificationStore((state) => state.confirm);
  const mismatch = useVerificationStore((state) => state.mismatch);
  const cancel = useVerificationStore((state) => state.cancel);
  const key = verificationSessionKey(clientId, flow);
  const pending = useVerificationStore((state) => state.pendingActions[key] ?? false);
  const actionError = useVerificationStore((state) => state.actionErrors[key] ?? null);
  const [restoring, setRestoring] = useState(true);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const restoreRequest = useRef(0);
  const restore = useCallback(async () => {
    if (!isCurrent()) return;
    const request = ++restoreRequest.current;
    const isLatest = () => isCurrent() && request === restoreRequest.current;
    setRestoring(true);
    setRestoreError(null);
    try {
      await hydrate(clientId);
      if (isLatest() && !selectVerificationSession(useVerificationStore.getState(), clientId, flow)) {
        setRestoreError(t("settings.security.verification.unavailable", {
          defaultValue: "This device confirmation could not be restored. Retry, or go back to start again.",
        }));
      }
    } catch (error) {
      if (isLatest()) setRestoreError(error instanceof Error ? error.message : String(error));
    } finally {
      if (isLatest()) setRestoring(false);
    }
  }, [clientId, flow, hydrate, isCurrent, t]);

  useEffect(() => {
    if (session) return;
    void restore();
    return () => { restoreRequest.current += 1; };
  }, [restore, session]);

  if (!session) {
    return (
      <div className="flex flex-col items-center justify-center space-y-6 py-16">
        {restoring && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 aria-hidden="true" className="h-5 w-5 shrink-0 animate-spin text-primary motion-reduce:animate-none" />
          {t("settings.security.verification.loading", {
            defaultValue: "Restoring verification state…",
          })}
        </p>}
        {restoreError && <StatusPanel variant="error" className="max-w-md break-words">{restoreError}</StatusPanel>}
        <div className="flex flex-wrap justify-center gap-2">
          <Button variant="outline" onClick={onCancel}>{t("common.actions.back", { defaultValue: "Back" })}</Button>
          {!restoring && <Button onClick={() => { void restore(); }}>{t("common.actions.retry", { defaultValue: "Retry" })}</Button>}
        </div>
      </div>
    );
  }

  switch (session.state.phase) {
    case "done":
      return (
        <div className="flex flex-col items-center justify-center space-y-6 py-16">
          <div className="flex h-24 w-24 items-center justify-center rounded-full bg-success/10">
            <ShieldCheck className="h-12 w-12 text-success" />
          </div>
          <div className="text-center">
            <h3 className="text-lg font-semibold text-foreground">
              {t("settings.security.verification.complete.title", {
                defaultValue: "Verification Complete",
              })}
            </h3>
            <p className="mt-1 text-sm text-muted-foreground">
              {t("settings.security.verification.complete.description", {
                defaultValue: "The device has been verified successfully.",
              })}
            </p>
          </div>
          <Button onClick={onComplete}>
            {t("common.actions.done", { defaultValue: "Done" })}
          </Button>
        </div>
      );
    case "cancelled":
    case "expired":
      return (
        <FailedVerification
          message={actionError ?? (
            session.state.cancellation.reason
            || t("settings.security.verification.failed.description", {
              defaultValue: "The verification was cancelled or failed.",
            })
          )}
          onCancel={onCancel}
        />
      );
    case "failed":
      return (
        <FailedVerification
          message={actionError ?? session.state.error}
          onCancel={onCancel}
        />
      );
    case "requested":
    case "ready":
    case "comparing_emojis":
      break;
  }

  return (
    <div className="space-y-4">
      <SasVerificationView
        actionsDisabled={pending}
        state={session.state}
        waitingFor={session.other_device_id ?? deviceId}
        onCancel={canPerformVerificationAction(session, "cancel")
          ? () => { if (isCurrent()) void cancel(clientId, flow).catch(() => undefined); }
          : null}
        onMismatch={canPerformVerificationAction(session, "mismatch")
          ? () => { if (isCurrent()) void mismatch(clientId, flow).catch(() => undefined); }
          : null}
        onConfirm={canPerformVerificationAction(session, "confirm")
          ? () => { if (isCurrent()) void confirm(clientId, flow).catch(() => undefined); }
          : null}
      />
      {pending && (
        <p role="status" className="text-center text-sm text-muted-foreground">
          {t("verification.action.pending", { defaultValue: "Updating verification…" })}
        </p>
      )}
      {actionError && <StatusPanel variant="error" className="break-words">{actionError}</StatusPanel>}
    </div>
  );
}

function FailedVerification({
  message,
  onCancel,
}: {
  message: string;
  onCancel: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-col items-center justify-center space-y-6 py-16">
      <div className="flex h-24 w-24 items-center justify-center rounded-full bg-destructive/10">
        <XCircle className="h-12 w-12 text-destructive" />
      </div>
      <div className="text-center">
        <h3 className="text-lg font-semibold text-foreground">
          {t("settings.security.verification.failed.title", {
            defaultValue: "Verification Failed",
          })}
        </h3>
        <p role="alert" className="mt-1 break-words text-sm text-muted-foreground">{message}</p>
      </div>
      <Button variant="outline" onClick={onCancel}>
        {t("common.actions.back", { defaultValue: "Back" })}
      </Button>
    </div>
  );
}
