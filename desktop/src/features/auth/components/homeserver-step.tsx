import { Globe, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusPanel } from "@/components/ui/status-panel";
import type { AuthMode } from "../model/login";

interface HomeserverStepProps {
  homeserverUrl: string;
  customServer: boolean;
  authMode: AuthMode;
  isLoading: boolean;
  error: string | null;
  onChooseCustomServer: () => void;
  onHomeserverUrlChange: (value: string) => void;
  onSubmit: () => Promise<void> | void;
}

export function HomeserverStep({
  homeserverUrl,
  customServer,
  authMode,
  isLoading,
  error,
  onChooseCustomServer,
  onHomeserverUrlChange,
  onSubmit,
}: HomeserverStepProps) {
  const { t } = useTranslation();
  const inputLabel = authMode === "create-account"
    ? t("auth.fields.accountServer", { defaultValue: "Server name or URL" })
    : t("auth.fields.accountOrServer", { defaultValue: "Matrix ID or server" });
  let submitLabel: string = t("common.actions.continue", { defaultValue: "Continue" });
  if (error) submitLabel = t("common.actions.retry", { defaultValue: "Retry" });
  if (isLoading) submitLabel = t("auth.actions.connecting", { defaultValue: "Connecting…" });
  return (
    <form className="space-y-4" onSubmit={(event) => {
      event.preventDefault();
      if (!isLoading && homeserverUrl.trim()) void onSubmit();
    }}>
      {customServer && (
        <div className="space-y-2">
          <Label htmlFor="homeserver">
            {inputLabel}
          </Label>
          <Input
            id="homeserver"
            name="homeserver"
            placeholder={authMode === "create-account" ? "example.org" : "@you:example.org"}
            value={homeserverUrl}
            onChange={(event) => onHomeserverUrlChange(event.target.value)}
            aria-describedby={`homeserver-hint${error ? " homeserver-error" : ""}`}
            autoCapitalize="none"
            spellCheck={false}
            autoFocus
          />
          <p id="homeserver-hint" className="text-xs leading-5 text-muted-foreground">
            {t("auth.serverEntryHint", {
              defaultValue: "Enter a server such as example.org, or your full Matrix ID such as @you:example.org. An email address cannot identify your server. Use a full HTTPS URL to connect directly to a specific server.",
            })}
          </p>
        </div>
      )}
      {!customServer && (
        <div className="flex items-center gap-3 rounded-lg bg-muted/50 px-4 py-3">
          <Globe className="h-5 w-5 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            <p className="text-xs text-muted-foreground">
              {t("auth.accountProvider", { defaultValue: "Account provider" })}
            </p>
            <p className="text-sm font-medium">matrix.org</p>
          </div>
        </div>
      )}
      {error && (
        <StatusPanel id="homeserver-error" variant="error">
          <p>{t("auth.serverUnavailable", { defaultValue: "Could not connect to this provider. Check the address and your connection, then try again." })}</p>
          <p className="mt-1 break-words text-xs">{error}</p>
        </StatusPanel>
      )}
      <Button type="submit" className="h-auto min-h-9 w-full whitespace-normal" disabled={isLoading || !homeserverUrl.trim()}>
        {isLoading && <Loader2 className="h-4 w-4 animate-spin" />}
        {submitLabel}
      </Button>
      <p role="status" className="sr-only">
        {isLoading ? t("auth.checkingProvider", { defaultValue: "Checking your account provider…" }) : ""}
      </p>
      {!customServer && (
        <Button type="button" variant="outline" className="h-auto min-h-9 w-full whitespace-normal" onClick={onChooseCustomServer}>
          {t("auth.actions.useAnotherServer", { defaultValue: "Use another server" })}
        </Button>
      )}
    </form>
  );
}
