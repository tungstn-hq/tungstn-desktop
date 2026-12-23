import { useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ExternalLink, Loader2, LogIn } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import type { HomeserverInfo } from "@/core/types";

export type BrowserSignInMethod = { kind: "oauth" } | { kind: "sso"; idpId: string | null };

export function BrowserSignInSection({
  oauthAvailable, ssoAvailable, flows, disabled, pending, onLogin, onCancel,
}: {
  oauthAvailable: boolean;
  ssoAvailable: boolean;
  flows: HomeserverInfo["sso_flows"];
  disabled: boolean;
  pending: BrowserSignInMethod | null;
  onLogin: (method: BrowserSignInMethod) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [otherOptionsOpen, setOtherOptionsOpen] = useState(false);
  const initiatingButton = useRef<HTMLButtonElement | null>(null);
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    if (!pending && !disabled && restoreFocus.current) {
      restoreFocus.current = false;
      initiatingButton.current?.focus();
    }
  }, [pending, disabled]);

  const browserButton = (method: BrowserSignInMethod, label: string, secondary = false) => {
    const isPending = method.kind === "oauth"
      ? pending?.kind === "oauth"
      : pending?.kind === "sso" && pending.idpId === method.idpId;
    return (
      <Button
        key={method.kind === "oauth" ? "oauth" : JSON.stringify(["sso", method.idpId])}
        variant={secondary ? "outline" : "default"}
        className="h-auto min-h-9 w-full whitespace-normal"
        disabled={disabled}
        onClick={(event) => {
          initiatingButton.current = event.currentTarget;
          onLogin(method);
        }}
      >
        {isPending
          ? <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
          : <LogIn className="h-4 w-4" />}
        {label}
        <ExternalLink className="h-4 w-4" />
      </Button>
    );
  };
  const ssoOptions = flows.length ? flows : [{ id: null, name: null, icon_url: null }];
  const genericSsoLabel = oauthAvailable
    ? t("auth.browserSignIn.alternative", { defaultValue: "Use another browser sign-in" })
    : t("auth.actions.signInWithBrowser", { defaultValue: "Sign in with browser" });
  const ssoButtons = ssoOptions.map((flow) => browserButton(
    { kind: "sso", idpId: flow.id },
    flow.name
      ? t("auth.actions.continueWith", { provider: flow.name, defaultValue: "Continue with {{provider}}" })
      : genericSsoLabel,
    oauthAvailable,
  ));
  const disclosureIconClass = `h-4 w-4 ${otherOptionsOpen ? "rotate-180" : ""}`;

  return (
    <div className="space-y-3">
      {oauthAvailable && browserButton(
        { kind: "oauth" },
        t("auth.actions.signInWithBrowser", { defaultValue: "Sign in with browser" }),
      )}
      {ssoAvailable && (oauthAvailable ? (
        <Collapsible open={otherOptionsOpen} onOpenChange={setOtherOptionsOpen}>
          <CollapsibleTrigger asChild>
            <Button variant="ghost" className="h-auto min-h-9 w-full whitespace-normal" disabled={disabled}>
              {t("auth.browserSignIn.otherOptions", { defaultValue: "Other sign-in options" })}
              <ChevronDown className={disclosureIconClass} />
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent className="space-y-2 pt-2">
            <p className="text-xs text-muted-foreground">
              {t("auth.browserSignIn.alternativesDescription", { defaultValue: "If browser sign-in does not work for your account, try one of these options." })}
            </p>
            {ssoButtons}
          </CollapsibleContent>
        </Collapsible>
      ) : <div className="space-y-2">{ssoButtons}</div>)}
      {pending && <>
        <p role="status" className="text-sm text-muted-foreground">
          {t("auth.browserSignIn.waiting", { defaultValue: "Finish signing in with this provider in your browser. Tungstn will help you set up this device when you return." })}
        </p>
        <Button className="h-auto min-h-9 w-full whitespace-normal" variant="outline" onClick={() => {
          restoreFocus.current = true;
          onCancel();
        }}>
          {t("common.actions.cancel", { defaultValue: "Cancel" })}
        </Button>
      </>}
    </div>
  );
}
