import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as bridge from "@/core/bridge/verification";
import type { CrossSigningAuthRequired, IdentityResetResult, SecurityState } from "@/core/types";
import { canResetIdentity } from "./setup-model";
import { clearRecoverySaved } from "./setup-progress";
import type { SecuritySetupRequest } from "./setup-store";

type ResetStage = "review" | "confirm" | "auth" | "oauth" | "interrupted" | "complete";
interface ResetState {
  stage: ResetStage;
  auth: CrossSigningAuthRequired | null;
  approvalUrl: string | null;
  password: string;
  error: string | null;
}

const initial: ResetState = { stage: "review", auth: null, approvalUrl: null, password: "", error: null };

/** Owns only the presentation of the existing SDK reset/reauthentication flow. */
export function useIdentityReset({ request, current, onSecurity, onLeave }: {
  request: SecuritySetupRequest;
  current: () => boolean;
  onSecurity: (security: SecurityState) => void;
  onLeave: (interrupted: boolean, complete: boolean) => void;
}) {
  const { t } = useTranslation();
  const [state, setState] = useState(initial);
  const latest = useRef(state);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const started = useRef(false);
  const update = (next: ResetState) => { latest.current = next; setState(next); };
  const failure = () => t("securitySetup.reset.failed", {
    defaultValue: "The reset did not finish. Recovery or backup may already have changed. Check your connection, then return to the current device options before deciding whether to try again.",
  });
  const apply = (result: IdentityResetResult) => {
    if (!current()) return;
    switch (result.type) {
      case "complete":
        started.current = false;
        update({ ...initial, stage: "complete" });
        return;
      case "auth_required":
        update({ ...initial, stage: "auth", auth: result.auth,
          error: result.auth.auth_error ? t("securitySetup.reset.passwordRejected", {
            defaultValue: "Your password was not accepted. Check it and try again, or cancel the reset.",
          }) : null });
        return;
      case "oauth_required": {
        let approvalUrl: string | null = null;
        try {
          const url = new URL(result.approval_url);
          if (url.protocol === "https:" || url.protocol === "http:") approvalUrl = url.href;
        } catch { /* An unusable provider response must not become an executable link. */ }
        update({ ...initial, stage: "oauth", approvalUrl,
          error: approvalUrl ? null : t("securitySetup.reset.approvalUnavailable", {
            defaultValue: "The account provider did not supply a usable approval page. Cancel and review the current device options.",
          }) });
        return;
      }
      default:
        update({ ...initial, stage: "interrupted", error: failure() });
    }
  };
  const run = async (action: () => Promise<void>, failed: () => void) => {
    if (!current() || pending.current) return;
    pending.current = true;
    setBusy(true);
    update({ ...latest.current, error: null });
    try { await action(); }
    catch { if (current()) failed(); }
    finally { pending.current = false; if (current()) setBusy(false); }
  };

  return {
    ...state,
    busy,
    open: () => { if (current() && !pending.current) update(initial); },
    review: () => { if (current() && !pending.current) update(initial); },
    confirm: () => {
      if (current() && !pending.current && latest.current.stage === "review") update({ ...initial, stage: "confirm" });
    },
    setPassword: (password: string) => {
      if (current() && !pending.current) update({ ...latest.current, password, error: null });
    },
    begin: () => {
      if (latest.current.stage !== "confirm") return;
      void run(async () => {
        const next = await bridge.getSecurityState(request.clientId);
        if (!current()) return;
        onSecurity(next);
        if (!canResetIdentity(next)) {
          update({ ...initial, error: t("securitySetup.reset.optionsChanged", {
            defaultValue: "The available device options have changed. Go back and review them before continuing.",
          }) });
          return;
        }
        // The SDK deletes backup and disables recovery before requesting auth.
        started.current = true;
        clearRecoverySaved(request.clientId);
        apply(await bridge.resetIdentity(request.clientId));
      }, () => update({ ...initial, stage: started.current ? "interrupted" : "confirm",
        error: started.current ? failure() : t("securitySetup.checkFailed", {
          defaultValue: "Security options could not be checked. Check your connection and retry.",
        }) }));
    },
    submitPassword: () => {
      const flow = latest.current;
      if (flow.stage !== "auth" || !flow.auth?.supports_password || !flow.password) return;
      void run(async () => {
        update({ ...flow, password: "", error: null });
        apply(await bridge.continueResetIdentityWithPassword(request.clientId, flow.password, flow.auth?.session));
      }, () => update({ ...flow, password: "", error: failure() }));
    },
    continueOauth: () => {
      const flow = latest.current;
      if (flow.stage !== "oauth" || !flow.approvalUrl) return;
      void run(async () => { apply(await bridge.continueResetIdentityOauth(request.clientId)); },
        () => update({ ...flow, error: failure() }));
    },
    leave: () => void run(async () => {
      const interrupted = started.current;
      const complete = latest.current.stage === "complete";
      if (interrupted) await bridge.cancelResetIdentity(request.clientId);
      if (!current()) return;
      started.current = false;
      update(initial);
      onLeave(interrupted, complete);
    }, () => update({ ...latest.current, error: t("securitySetup.reset.cancelFailed", {
      defaultValue: "Could not stop the pending reset. Try cancelling again. Any recovery or backup changes already made cannot be undone here.",
    }) })),
  };
}

export type IdentityResetController = ReturnType<typeof useIdentityReset>;
