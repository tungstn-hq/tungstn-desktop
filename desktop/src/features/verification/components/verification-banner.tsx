import type { TFunction } from "i18next";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ShieldAlert, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import * as verificationBridge from "@/core/bridge/verification";
import type { SecurityState } from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { workspaceGeneration } from "@/stores/workspace-generation";

interface VerificationBannerProps {
  onVerifyClick: () => void;
}

const INITIAL_STATUS_CHECK_DELAY_MS = 2000;
const STATUS_REFRESH_INTERVAL_MS = 5000;

export function VerificationBanner({ onVerifyClick }: VerificationBannerProps) {
  const { t } = useTranslation();
  const activeClientId = useClientStore((state) => state.activeClientId);
  const [securityState, setSecurityState] = useState<SecurityState | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let mounted = true;
    const generation = workspaceGeneration();
    let timer: number;
    setSecurityState(null);
    setDismissed(false);
    if (!activeClientId) return () => { mounted = false; };

    const check = async () => {
      try {
        const nextState = await verificationBridge.getSecurityState(activeClientId);
        if (mounted && generation === workspaceGeneration() && useClientStore.getState().activeClientId === activeClientId) {
          setSecurityState(nextState);
        }
      } catch {
        // Security settings shows actionable errors; the global banner stays quiet.
      }
      if (mounted && generation === workspaceGeneration()) {
        timer = window.setTimeout(() => { void check(); }, STATUS_REFRESH_INTERVAL_MS);
      }
    };

    timer = window.setTimeout(() => { void check(); }, INITIAL_STATUS_CHECK_DELAY_MS);
    return () => {
      mounted = false;
      window.clearTimeout(timer);
    };
  }, [activeClientId]);

  if (dismissed || !securityState || !needsAttention(securityState)) return null;

  const content = attentionContent(t, securityState);
  return (
    <div className="border-b border-warning/20 bg-warning/5 px-4 py-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-warning/10">
          <ShieldAlert className="h-4 w-4 text-warning" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">{content.title}</p>
          <p className="text-xs text-muted-foreground">{content.description}</p>
        </div>
        <Button size="sm" className="h-auto min-h-8 whitespace-normal" onClick={onVerifyClick}>
          {t("securitySetup.continueSetup", { defaultValue: "Continue setup" })}
        </Button>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          onClick={() => setDismissed(true)}
          aria-label={t("common.actions.close", { defaultValue: "Close" })}
          className="h-7 w-7 text-muted-foreground"
        >
          <X className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}

function needsAttention(state: SecurityState): boolean {
  return state.device_verification !== "verified" ||
    state.recovery === "incomplete" ||
    (
      state.recovery === "disabled" &&
      state.cross_signing_private_keys === "complete"
    );
}

function attentionContent(
  t: TFunction,
  state: SecurityState,
): { title: string; description: string } {
  if (!state.cross_signing_identity_exists) {
    return {
      title: t("securitySetup.initialTitle", {
        defaultValue: "Setting up this device",
      }),
      description: t("securitySetup.pendingDescription", {
        defaultValue: "Check this device's access to your encrypted chats.",
      }),
    };
  }
  if (
    state.device_verification === "unverified"
  ) {
    return {
      title: t("securitySetup.confirmTitle", {
        defaultValue: "Confirm this device",
      }),
      description: t("securitySetup.confirmDescription", {
        defaultValue: "Use another signed-in device or your recovery key to access your encrypted chats.",
      }),
    };
  }
  if (state.recovery === "incomplete") {
    return {
      title: t("securitySetup.useRecovery", {
        defaultValue: "Use recovery key",
      }),
      description: t("verification.sdkState.recover.description", {
        defaultValue: "This session has not unlocked your encrypted identity and message backup.",
      }),
    };
  }
  if (state.recovery === "disabled") {
    return {
      title: t("auth.logout.saveRecovery", {
        defaultValue: "Save recovery key",
      }),
      description: t("verification.sdkState.enableRecovery.description", {
        defaultValue: "Create and safely store a recovery key before signing out.",
      }),
    };
  }
  return {
    title: t("verification.sdkState.unverified.title", {
      defaultValue: "This session is not verified",
    }),
    description: t("securitySetup.pendingDescription", {
      defaultValue: "Check this device's access to your encrypted chats.",
    }),
  };
}
