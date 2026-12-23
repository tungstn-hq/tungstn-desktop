import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as bridge from "@/core/bridge/verification";
import { CoreCommandError } from "@/core/bridge/common";
import type { RecoveryKeyCreationResult, SecurityState, VerificationFlowRef } from "@/core/types";
import { exportEmergencyKit } from "@/core/platform/emergency-kit";
import { writeClipboardText } from "@/lib/clipboard";
import { selectVerificationSession, useVerificationStore } from "../state/verification-store";
import { canEnterRecovery, canResetIdentity, setupStatus } from "./setup-model";
import { useIdentityReset } from "./use-identity-reset";
import { acknowledgeRecoverySaved, clearRecoverySaved, deferRecovery, recoveryWasDeferred, reconcileRecoverySaved } from "./setup-progress";
import { closeSecuritySetup, isCurrentSetup, reportSecuritySetupReady, stopSecuritySetupContinuation, useSecuritySetupStore, type SecuritySetupRequest } from "./setup-store";
import { emergencyKitContent } from "./emergency-kit-content";

type Screen = "overview" | "recovery_input" | "create_key" | "show_key"
  | "confirm_key" | "leave_key" | "verification" | "lost_devices" | "identity_reset";

/** Ephemeral, generation-bound coordinator; secret inputs never enter storage. */
export function useSecuritySetup(request: SecuritySetupRequest) {
  const { t } = useTranslation();
  const [security, setSecurity] = useState<SecurityState | null>(null);
  const [checking, setChecking] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [screen, setScreen] = useState<Screen>("overview");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [created, setCreated] = useState<(RecoveryKeyCreationResult & { createdAt: string }) | null>(null);
  const key = created?.recovery_key ?? "";
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const exportLifetime = useRef<AbortController | null>(null);
  const [confirmation, setConfirmation] = useState("");
  const [input, setInput] = useState("");
  const [inputInvalid, setInputInvalid] = useState(false);
  const [copied, setCopied] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [flow, setFlow] = useState<VerificationFlowRef | null>(null);
  const alive = useRef(false);
  const initial = useRef(true);
  const operationPending = useRef(false);
  const revision = useRef(0);
  const readiness = useRef({ allowed: true, revision: 0 });
  const session = useVerificationStore((state) => flow
    ? selectVerificationSession(state, request.clientId, flow) : null);
  const verificationRestoring = useVerificationStore((state) => state.hydratingByClient[request.clientId] ?? false);
  const current = useCallback(() => alive.current && isCurrentSetup(request), [request]);

  const refresh = useCallback(async () => {
    if (!current()) return;
    const attempt = ++revision.current;
    const readinessRevision = readiness.current.revision;
    setChecking(true);
    setLoadFailed(false);
    try {
      const next = await bridge.getSecurityState(request.clientId);
      if (!current() || attempt !== revision.current) return;
      setSecurity(next);
      reconcileRecoverySaved(request.clientId, next);
      if (next.device_verification === "verified" && readiness.current.allowed
        && readiness.current.revision === readinessRevision) reportSecuritySetupReady(request);
      if (initial.current) {
        initial.current = false;
        if (request.automatic && next.device_verification === "verified"
          && (next.recovery === "enabled" || recoveryWasDeferred(request.clientId, next))) {
          closeSecuritySetup(request);
          return;
        }
        if (request.intent === "recover" && canEnterRecovery(next)) setScreen("recovery_input");
        if (request.intent === "lost_devices") setScreen("lost_devices");
        if (request.intent === "save_recovery" && next.recovery_setup === "create_key") setScreen("create_key");
        if (request.intent === "replace_key" && next.recovery_setup === "change_key") {
          setReplacing(true);
          setScreen("create_key");
        }
      }
    } catch {
      if (current() && attempt === revision.current) {
        // Once shown, keep the dialog mounted during Retry so its focus and
        // cancellation remain available while the next check is in flight.
        initial.current = false;
        setLoadFailed(true);
        setSecurity(null);
      }
    } finally {
      if (current() && attempt === revision.current) setChecking(false);
    }
  }, [current, request]);

  useEffect(() => {
    alive.current = true;
    const lifetime = new AbortController();
    exportLifetime.current = lifetime;
    // Invalidate native work synchronously when the request/account is retired.
    const unsubscribe = useSecuritySetupStore.subscribe(() => {
      if (!isCurrentSetup(request)) lifetime.abort();
    });
    void refresh();
    return () => { alive.current = false; revision.current += 1; unsubscribe(); lifetime.abort(); };
  }, [refresh, request]);

  const status = setupStatus(security);
  const reset = useIdentityReset({
    request, current, onSecurity: setSecurity,
    onLeave: (interrupted, complete) => {
      setScreen(complete ? "overview" : "lost_devices");
      if (interrupted) setNotice(t("securitySetup.reset.stopped", {
        defaultValue: "The reset has stopped. Recovery may already be disabled and the previous message backup deleted. Cancelling does not restore those changes. Review the current options below.",
      }));
      void refresh();
    },
  });
  useEffect(() => {
    if (checking || loadFailed || screen !== "overview"
      || !["checking", "initial_setup", "confirm_device"].includes(status)) return;
    // Re-read the SDK projection, never infer readiness from the timer.
    const timer = window.setTimeout(() => { void refresh(); }, 3000);
    return () => window.clearTimeout(timer);
  }, [checking, loadFailed, refresh, screen, status]);

  useEffect(() => {
    if (!flow || session?.state.phase !== "done" || !current() || !readiness.current.allowed) return;
    useVerificationStore.getState().dismiss(request.clientId, flow);
    setFlow(null);
    setScreen("overview");
    void refresh();
  }, [current, flow, refresh, request.clientId, session?.state.phase]);

  const run = async (action: () => Promise<void>, failure: string | ((cause: unknown) => string)) => {
    if (!current() || operationPending.current) return;
    operationPending.current = true;
    setBusy(true);
    setError(null);
    setExportNotice(null);
    try {
      await action();
    } catch (cause) {
      if (current()) setError(typeof failure === "function" ? failure(cause) : failure);
    } finally {
      operationPending.current = false;
      if (current()) setBusy(false);
    }
  };

  const finish = () => {
    if (!current()) return;
    setCreated(null);
    setInput("");
    setConfirmation("");
    closeSecuritySetup(request);
  };

  const deferUnfinishedRecoveryAndFinish = () => {
    if (!current()) return;
    if (security?.device_verification === "verified"
      && ["create_key", "recover"].includes(security.recovery_setup ?? "unavailable")) {
      deferRecovery(request.clientId, security);
    }
    finish();
  };

  const cancelVerification = async () => {
    if (!flow) return;
    readiness.current = { allowed: false, revision: readiness.current.revision + 1 };
    if (!session || !["done", "cancelled", "expired", "failed"].includes(session.state.phase)) {
      await useVerificationStore.getState().cancel(request.clientId, flow);
    }
    if (!current()) return;
    useVerificationStore.getState().dismiss(request.clientId, flow);
    setFlow(null);
  };

  const back = () => {
    if (!current() || operationPending.current) return;
    if (screen === "identity_reset") { reset.leave(); return; }
    setError(null);
    if (screen === "confirm_key" || screen === "leave_key") {
      setScreen("show_key");
      return;
    }
    if (flow) {
      void run(async () => {
        await cancelVerification();
        if (current()) setScreen("overview");
      }, t("securitySetup.verificationCancelFailed", { defaultValue: "Could not cancel device confirmation. Try again." }));
      return;
    }
    setInput("");
    setScreen("overview");
  };

  const close = () => {
    if (!current() || operationPending.current) return;
    // Stop a queued-message continuation on user intent, before SDK cancellation
    // yields. A late verification completion must not turn Close into a retry.
    stopSecuritySetupContinuation(request);
    if (screen === "identity_reset") { reset.leave(); return; }
    if (key) {
      setScreen("leave_key");
    } else if (flow) {
      void run(async () => { await cancelVerification(); if (current()) deferUnfinishedRecoveryAndFinish(); },
        t("securitySetup.verificationCancelFailed", { defaultValue: "Could not cancel device confirmation. Try again." }));
    } else {
      deferUnfinishedRecoveryAndFinish();
    }
  };

  return {
    security, checking, loadFailed, status, screen, busy: busy || reset.busy, error, notice, key, confirmation, input, reset,
    copied, replacing, session, exportNotice, inputInvalid,
    canExport: Boolean(created?.user_id && created.homeserver_url),
    hidden: request.automatic && initial.current && checking && !loadFailed,
    refresh,
    back,
    close,
    finish,
    setConfirmation,
    setInput: (value: string) => { setInput(value); setInputInvalid(false); setError(null); },
    recover: () => void run(async () => {
      if (!canEnterRecovery(security) || !input.trim()) return;
      readiness.current = { allowed: false, revision: readiness.current.revision + 1 };
      setInputInvalid(false);
      await bridge.recoverWithRecoveryKey(request.clientId, input);
      if (!current()) return;
      readiness.current.allowed = true;
      setInput("");
      setSecurity(null);
      setScreen("overview");
      void refresh();
    }, (cause) => {
      if (cause instanceof CoreCommandError && cause.code === "InvalidRecoveryKey") {
        setInputInvalid(true);
        return t("securitySetup.invalidRecoveryKey", {
          defaultValue: "This key could not unlock the current recovery setup. Check that you pasted the complete key from your latest saved copy, then try again.",
        });
      }
      return t("securitySetup.recoveryUnavailable", {
        defaultValue: "Recovery could not finish. Check your connection and try again, or go back to the device options. A service failure does not mean your key is wrong.",
      });
    }),
    createKey: () => void run(async () => {
      if (security?.recovery_setup !== (replacing ? "change_key" : "create_key")) return;
      const result = replacing
        ? await bridge.changeRecoveryKey(request.clientId)
        : await bridge.enableRecovery(request.clientId);
      if (!current()) return;
      clearRecoverySaved(request.clientId);
      setCreated({ ...result, createdAt: new Date().toISOString() });
      setScreen("show_key");
      setConfirmation("");
      setCopied(false);
      setSecurity(null);
      void refresh();
    }, t("securitySetup.creationFailed", {
      defaultValue: "Could not finish recovery setup. Check the current recovery options before trying again; the server may already have saved a change.",
    })),
    copy: () => void run(async () => {
      if (!key) return;
      await writeClipboardText(key);
      if (current()) setCopied(true);
    }, t("common.errors.copyFailed", { defaultValue: "Could not copy to clipboard. Please try again." })),
    downloadKit: () => void run(async () => {
      if (!created?.user_id || !created.homeserver_url || !exportLifetime.current) return;
      const result = await exportEmergencyKit({
        title: t("securitySetup.kit.title", { defaultValue: "Tungstn emergency recovery kit" }),
        content: emergencyKitContent(t, {
          userId: created.user_id, homeserver: created.homeserver_url,
          key: created.recovery_key, createdAt: created.createdAt,
        }),
      }, exportLifetime.current.signal);
      if (!current()) return;
      if (result.status === "failed") {
        setError(t("securitySetup.exportFailed", { defaultValue: "The emergency kit could not be saved. Try again, or copy the key to a safe place. Your key has not changed." }));
      } else if (result.status === "cancelled") {
        setExportNotice(t("securitySetup.exportCancelled", { defaultValue: "Download cancelled. You can try again or choose another way to save this key." }));
      } else {
        setExportNotice(t("securitySetup.kitDownloaded", { defaultValue: "Emergency kit downloaded. Open the saved file and check that you can find the key before confirming." }));
      }
    }, t("securitySetup.exportFailed", { defaultValue: "The emergency kit could not be saved. Try again, or copy the key to a safe place. Your key has not changed." })),
    acknowledgeSaved: () => void run(async () => {
      if (!key || key.replace(/\s+/g, "") !== confirmation.replace(/\s+/g, "")) return;
      // Creation supplies an SDK-validated ID. A later projection alone cannot
      // bind the displayed key to the setup that is now on the server.
      const next = await bridge.getSecurityState(request.clientId);
      if (!current()) return;
      setSecurity(next);
      if (!created?.recovery_key_id || next.recovery !== "enabled"
        || next.recovery_key_id !== created.recovery_key_id) {
        setError(t("securitySetup.savedKeyCheckFailed", { defaultValue: "The current recovery setup could not be matched to this key. Keep your saved copy and try again. If you close, this key cannot be shown again. A replacement key may have been created on another device." }));
        return;
      }
      if (!acknowledgeRecoverySaved(request.clientId, created.recovery_key_id)) {
        setError(t("securitySetup.saveConfirmationNotRemembered", { defaultValue: "Your key matches, but Tungstn could not remember your save confirmation on this desktop. Keep your saved copy. You can retry confirmation or close this view; reminders may still appear." }));
        return;
      }
      finish();
    }, t("securitySetup.savedKeyCheckFailed", { defaultValue: "The current recovery setup could not be matched to this key. Keep your saved copy and try again. If you close, this key cannot be shown again. A replacement key may have been created on another device." })),
    startVerification: () => void run(async () => {
      if (!security?.can_verify_with_another_device) return;
      readiness.current = { allowed: false, revision: readiness.current.revision + 1 };
      const nextFlow = await useVerificationStore.getState().requestSelfVerification(request.clientId);
      if (!current()) return;
      readiness.current.allowed = true;
      setFlow(nextFlow);
      setScreen("verification");
    }, t("securitySetup.verificationFailed", { defaultValue: "Could not start device confirmation. Try again or use your recovery key." })),
    verificationRestoring,
    restoreVerification: () => {
      if (!current() || !flow || useVerificationStore.getState().hydratingByClient[request.clientId]) return;
      void useVerificationStore.getState().hydrate(request.clientId).catch(() => undefined);
    },
    confirmVerification: () => {
      if (!current() || !flow) return;
      void useVerificationStore.getState().confirm(request.clientId, flow).catch(() => undefined);
    },
    mismatchVerification: () => {
      if (!current() || !flow) return;
      readiness.current = { allowed: false, revision: readiness.current.revision + 1 };
      void useVerificationStore.getState().mismatch(request.clientId, flow).catch(() => undefined);
    },
    openRecovery: () => { if (canEnterRecovery(security)) { setError(null); setInputInvalid(false); setScreen("recovery_input"); } },
    openCreation: (replace = false) => {
      if (security?.recovery_setup !== (replace ? "change_key" : "create_key")) return;
      setError(null);
      setReplacing(replace);
      setScreen("create_key");
    },
    showLostDevices: () => {
      if (!current() || operationPending.current) return;
      setError(null);
      if (flow) {
        void run(async () => {
          await cancelVerification();
          if (current()) setScreen("lost_devices");
        }, t("securitySetup.verificationCancelFailed", { defaultValue: "Could not cancel device confirmation. Try again." }));
      } else setScreen("lost_devices");
    },
    reviewIdentityReset: () => {
      if (!current() || operationPending.current || !canResetIdentity(security)) return;
      setInput("");
      setError(null);
      setNotice(null);
      reset.open();
      setScreen("identity_reset");
    },
    confirmSaved: () => { setConfirmation(""); setScreen("confirm_key"); },
  };
}

export type SecuritySetupController = ReturnType<typeof useSecuritySetup>;
