import { useMemo, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  parseTrustedRemoteGifOriginInput,
  useTrustedRemoteGifOriginsStore,
} from "@/features/timeline";

const EMPTY_ORIGINS: string[] = [];

interface TrustedRemoteGifOriginsPanelProps {
  clientId: string | null;
}

export function TrustedRemoteGifOriginsPanel({
  clientId,
}: TrustedRemoteGifOriginsPanelProps) {
  const { t } = useTranslation();
  const [draftOrigin, setDraftOrigin] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  const rawOrigins = useTrustedRemoteGifOriginsStore((state) => (
    clientId && Object.hasOwn(state.originsByAccount, clientId)
      ? (state.originsByAccount[clientId] ?? EMPTY_ORIGINS)
      : EMPTY_ORIGINS
  ));
  const trustOrigin = useTrustedRemoteGifOriginsStore((state) => state.trustOrigin);
  const revokeOrigin = useTrustedRemoteGifOriginsStore((state) => state.revokeOrigin);
  const clearOriginsForAccount = useTrustedRemoteGifOriginsStore(
    (state) => state.clearOriginsForAccount,
  );
  const sortedOrigins = useMemo(
    () => [...rawOrigins].sort((left, right) => left.localeCompare(right)),
    [rawOrigins],
  );
  const hasOrigins = Boolean(clientId && sortedOrigins.length > 0);

  const handleAddOrigin = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!clientId) return;
    const normalized = parseTrustedRemoteGifOriginInput(draftOrigin);
    if (!normalized) {
      setInputError(
        t("settings.general.thirdParty.trustedGifOrigins.invalidInput", {
          defaultValue: "Enter a public HTTPS host or subdomain wildcard (for example *.tenor.com or https://gifdb.com).",
        }),
      );
      return;
    }
    if (rawOrigins.includes(normalized)) {
      setInputError(
        t("settings.general.thirdParty.trustedGifOrigins.alreadyTrusted", {
          defaultValue: "That host is already in your trusted list.",
        }),
      );
      return;
    }
    trustOrigin(clientId, normalized);
    setDraftOrigin("");
    setInputError(null);
  };

  let listContent = (
    <p className="text-xs text-muted-foreground">
      {t("settings.general.thirdParty.trustedGifOrigins.empty", {
        defaultValue: "No trusted GIF hosts for this account yet.",
      })}
    </p>
  );

  if (!clientId) {
    listContent = (
      <p
        data-slot="trusted-remote-gif-origins-unavailable"
        className="text-xs text-muted-foreground"
      >
        {t("settings.general.thirdParty.trustedGifOrigins.unavailable", {
          defaultValue: "Sign in to manage trusted GIF image hosts.",
        })}
      </p>
    );
  } else if (sortedOrigins.length > 0) {
    listContent = (
      <ul className="max-h-48 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border/70">
        {sortedOrigins.map((origin) => (
          <li
            key={origin}
            className="flex items-center justify-between gap-3 px-3 py-2"
          >
            <span className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">
              {origin}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={t("settings.general.thirdParty.trustedGifOrigins.removeAria", {
                defaultValue: "Remove {{origin}}",
                origin,
              })}
              onClick={() => revokeOrigin(clientId, origin)}
            >
              {t("common.actions.remove", { defaultValue: "Remove" })}
            </Button>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <div
      data-slot="trusted-remote-gif-origins-panel"
      aria-disabled={!clientId || undefined}
      className="space-y-2 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <div className="text-sm font-medium text-foreground">
            {t("settings.general.thirdParty.trustedGifOrigins.title", {
              defaultValue: "Trusted GIF image hosts",
            })}
          </div>
          {hasOrigins && (
            <Badge variant="secondary" className="text-xs font-normal tabular-nums">
              {sortedOrigins.length}
            </Badge>
          )}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={!hasOrigins}
          onClick={() => {
            if (!clientId) return;
            clearOriginsForAccount(clientId);
          }}
        >
          {t("settings.general.thirdParty.trustedGifOrigins.clearAll", {
            defaultValue: "Clear all",
          })}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        {t("settings.general.thirdParty.trustedGifOrigins.description", {
          defaultValue:
            'Origins approved with "Always allow" or added below (including subdomain wildcards like *.tenor.com, *.giphy.com, or *.klipy.com) load automatically even when auto-loading all external GIF links is off. Avoid wildcarding shared hosting domains.',
        })}
      </p>
      {clientId && (
        <form onSubmit={handleAddOrigin} className="space-y-1">
          <div className="flex items-center gap-2">
            <Input
              type="text"
              value={draftOrigin}
              onChange={(event) => {
                setDraftOrigin(event.target.value);
                if (inputError) setInputError(null);
              }}
              placeholder={t("settings.general.thirdParty.trustedGifOrigins.inputPlaceholder", {
                defaultValue: "*.tenor.com or https://gifdb.com",
              })}
              aria-label={t("settings.general.thirdParty.trustedGifOrigins.inputAria", {
                defaultValue: "Add trusted GIF host or wildcard",
              })}
              aria-invalid={inputError ? "true" : undefined}
              className="h-8 font-mono text-xs"
            />
            <Button
              type="submit"
              variant="outline"
              size="sm"
              disabled={!draftOrigin.trim()}
            >
              {t("common.actions.add", { defaultValue: "Add" })}
            </Button>
          </div>
          {inputError && (
            <p
              role="alert"
              data-slot="trusted-remote-gif-origins-error"
              className="text-xs text-destructive"
            >
              {inputError}
            </p>
          )}
        </form>
      )}
      {listContent}
    </div>
  );
}
