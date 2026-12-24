import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  clearGifSearchApiKey,
  getGifSearchAuthStatus,
  setGifSearchApiKey,
} from "@/core/bridge/media";
import type { GifSearchAuthStatus } from "@/core/types";
import {
  clearGifCategoryCache,
  parseHttpsGifSearchBaseUrl,
} from "@/features/timeline";

interface GifSearchApiKeyPanelProps {
  clientId: string | null;
  savedGifSearchUrl: string | null;
  matrixAuthEnabled: boolean;
  disabled: boolean;
}

export function GifSearchApiKeyPanel({
  clientId,
  savedGifSearchUrl,
  matrixAuthEnabled,
  disabled,
}: GifSearchApiKeyPanelProps) {
  const { t } = useTranslation();
  const [authStatus, setAuthStatus] = useState<GifSearchAuthStatus | null>(null);
  const [isLoadingStatus, setIsLoadingStatus] = useState(false);
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [isSavingApiKey, setIsSavingApiKey] = useState(false);
  const [isClearingApiKey, setIsClearingApiKey] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const statusRequestIdRef = useRef(0);
  const mutationRequestIdRef = useRef(0);
  const activeClientIdRef = useRef(clientId);
  const mountedRef = useRef(true);

  activeClientIdRef.current = clientId;

  const parsedBase = useMemo(
    () => (savedGifSearchUrl ? parseHttpsGifSearchBaseUrl(savedGifSearchUrl) : null),
    [savedGifSearchUrl],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (inputRef.current) {
        inputRef.current.value = "";
      }
    };
  }, []);

  useEffect(() => {
    mutationRequestIdRef.current += 1;
    setApiKeyDraft("");
    setErrorMessage(null);
    setIsSavingApiKey(false);
    setIsClearingApiKey(false);
    if (inputRef.current) {
      inputRef.current.value = "";
    }
  }, [clientId]);

  useEffect(() => {
    statusRequestIdRef.current += 1;
    const requestId = statusRequestIdRef.current;

    if (!clientId) {
      setAuthStatus(null);
      setIsLoadingStatus(false);
      return;
    }

    let cancelled = false;
    setIsLoadingStatus(true);
    void getGifSearchAuthStatus(clientId)
      .then((nextStatus) => {
        if (cancelled || !mountedRef.current || statusRequestIdRef.current !== requestId) return;
        setAuthStatus(nextStatus);
      })
      .catch(() => {
        if (cancelled || !mountedRef.current || statusRequestIdRef.current !== requestId) return;
        setAuthStatus(null);
      })
      .finally(() => {
        if (!cancelled && mountedRef.current && statusRequestIdRef.current === requestId) {
          setIsLoadingStatus(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [clientId, savedGifSearchUrl, matrixAuthEnabled]);

  const isBusy = isSavingApiKey || isClearingApiKey;
  const apiKeyConfigured = authStatus?.apiKeyConfigured === true;
  const canSave = Boolean(
    clientId
    && !disabled
    && !isBusy
    && !matrixAuthEnabled
    && parsedBase
    && apiKeyDraft.trim() !== "",
  );
  const canClear = Boolean(
    clientId
    && !disabled
    && !isBusy
    && apiKeyConfigured,
  );

  const handleSaveApiKey = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSave || !clientId || !parsedBase) return;
    const targetClientId = clientId;
    const trimmedDraft = apiKeyDraft.trim();
    if (!trimmedDraft) return;

    mutationRequestIdRef.current += 1;
    const requestId = mutationRequestIdRef.current;
    setIsSavingApiKey(true);
    setErrorMessage(null);
    try {
      const nextStatus = await setGifSearchApiKey(
        targetClientId,
        parsedBase.baseUrl,
        trimmedDraft,
      );
      clearGifCategoryCache(targetClientId);
      if (
        !mountedRef.current
        || mutationRequestIdRef.current !== requestId
        || activeClientIdRef.current !== targetClientId
      ) {
        return;
      }
      statusRequestIdRef.current += 1;
      setAuthStatus(nextStatus);
      setApiKeyDraft("");
      if (inputRef.current) {
        inputRef.current.value = "";
      }
      setErrorMessage(null);
    } catch (error: unknown) {
      if (
        !mountedRef.current
        || mutationRequestIdRef.current !== requestId
        || activeClientIdRef.current !== targetClientId
      ) {
        return;
      }
      setErrorMessage(
        error instanceof Error && error.message
          ? error.message
          : t("settings.general.thirdParty.gifSearchApiKey.saveFailed", {
            defaultValue: "Could not save GIF search API key.",
          }),
      );
    } finally {
      if (mountedRef.current && mutationRequestIdRef.current === requestId) {
        setIsSavingApiKey(false);
      }
    }
  };

  const handleClearApiKey = async () => {
    if (!canClear || !clientId) return;
    const targetClientId = clientId;

    mutationRequestIdRef.current += 1;
    const requestId = mutationRequestIdRef.current;
    setIsClearingApiKey(true);
    setErrorMessage(null);
    try {
      const nextStatus = await clearGifSearchApiKey(targetClientId);
      clearGifCategoryCache(targetClientId);
      if (
        !mountedRef.current
        || mutationRequestIdRef.current !== requestId
        || activeClientIdRef.current !== targetClientId
      ) {
        return;
      }
      statusRequestIdRef.current += 1;
      setAuthStatus(nextStatus);
      setApiKeyDraft("");
      if (inputRef.current) {
        inputRef.current.value = "";
      }
      setErrorMessage(null);
    } catch (error: unknown) {
      if (
        !mountedRef.current
        || mutationRequestIdRef.current !== requestId
        || activeClientIdRef.current !== targetClientId
      ) {
        return;
      }
      setErrorMessage(
        error instanceof Error && error.message
          ? error.message
          : t("settings.general.thirdParty.gifSearchApiKey.clearFailed", {
            defaultValue: "Could not clear GIF search API key.",
          }),
      );
    } finally {
      if (mountedRef.current && mutationRequestIdRef.current === requestId) {
        setIsClearingApiKey(false);
      }
    }
  };

  let statusTone: "muted" | "warning" = "muted";
  let statusText: string | null = null;

  if (!clientId) {
    statusText = t("settings.general.thirdParty.gifSearchApiKey.unavailable", {
      defaultValue: "Sign in to manage a GIF search API key.",
    });
  } else if (matrixAuthEnabled) {
    statusText = apiKeyConfigured
      ? t("settings.general.thirdParty.gifSearchApiKey.matrixPrecedenceWithKey", {
        defaultValue:
          "Matrix authentication takes precedence over API key authentication. A saved API key exists for this account, but it is inactive while Matrix authentication is enabled.",
      })
      : t("settings.general.thirdParty.gifSearchApiKey.matrixPrecedence", {
        defaultValue:
          "Matrix authentication takes precedence over API key authentication while enabled.",
      });
  } else if (apiKeyConfigured && authStatus?.apiKeyMatchesSavedUrl) {
    const boundUrl = authStatus.apiKeyBoundBaseUrl ?? parsedBase?.baseUrl ?? "";
    statusText = t("settings.general.thirdParty.gifSearchApiKey.savedForUrl", {
      defaultValue: "API key saved for {{url}}.",
      url: boundUrl,
    });
  } else if (apiKeyConfigured && !authStatus?.apiKeyMatchesSavedUrl) {
    statusTone = "warning";
    const boundUrl = authStatus?.apiKeyBoundBaseUrl;
    statusText = boundUrl
      ? t("settings.general.thirdParty.gifSearchApiKey.urlMismatch", {
        defaultValue:
          "Saved API key is bound to {{url}} and will not be sent to the current URL until replaced or cleared.",
        url: boundUrl,
      })
      : t("settings.general.thirdParty.gifSearchApiKey.urlMismatchUnknown", {
        defaultValue:
          "Saved API key is bound to a different URL and will not be sent to the current URL until replaced or cleared.",
      });
  } else if (!isLoadingStatus && !parsedBase) {
    statusText = t("settings.general.thirdParty.gifSearchApiKey.httpsUrlRequired", {
      defaultValue: "Save a public https:// GIF search URL above before storing an API key.",
    });
  }

  const saveLabel = apiKeyConfigured
    ? t("settings.general.thirdParty.gifSearchApiKey.replace", { defaultValue: "Replace key" })
    : t("settings.general.thirdParty.gifSearchApiKey.save", { defaultValue: "Save key" });

  const inputPlaceholder = apiKeyConfigured
    ? t("settings.general.thirdParty.gifSearchApiKey.replacePlaceholder", {
      defaultValue: "Enter new API key to replace saved key",
    })
    : t("settings.general.thirdParty.gifSearchApiKey.inputPlaceholder", {
      defaultValue: "Enter API key",
    });

  return (
    <div
      data-slot="gif-search-api-key-panel"
      aria-disabled={!clientId || undefined}
      className="space-y-2 py-3"
    >
      <div className="space-y-1">
        <div className="text-sm font-medium text-foreground">
          {t("settings.general.thirdParty.gifSearchApiKey.title", {
            defaultValue: "GIF Search API Key",
          })}
        </div>
        <div className="text-xs text-muted-foreground">
          {t("settings.general.thirdParty.gifSearchApiKey.description", {
            defaultValue:
              "Optional write-only API key sent by Tungstn to your saved HTTPS GIF search endpoint (for example, a KLIPY or Tenor v2 key). Stored encrypted per account and bound to the saved URL.",
          })}
        </div>
      </div>

      <form onSubmit={(event) => { void handleSaveApiKey(event); }} className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <Input
            ref={inputRef}
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={apiKeyDraft}
            disabled={!clientId || disabled || isBusy}
            placeholder={inputPlaceholder}
            aria-label={t("settings.general.thirdParty.gifSearchApiKey.inputAria", {
              defaultValue: "GIF search API key",
            })}
            aria-invalid={errorMessage ? "true" : undefined}
            className="h-9 min-w-[14rem] flex-1"
            onChange={(event) => {
              setApiKeyDraft(event.target.value);
              if (errorMessage) setErrorMessage(null);
            }}
          />
          <Button
            type="submit"
            variant="outline"
            size="sm"
            disabled={!canSave}
          >
            {saveLabel}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!canClear}
            onClick={() => { void handleClearApiKey(); }}
          >
            {t("settings.general.thirdParty.gifSearchApiKey.clear", {
              defaultValue: "Clear key",
            })}
          </Button>
        </div>

        {statusText && (
          <p
            data-slot="gif-search-api-key-status"
            className={statusTone === "warning" ? "text-xs text-warning" : "text-xs text-muted-foreground"}
          >
            {statusText}
          </p>
        )}

        {errorMessage && (
          <p
            role="alert"
            data-slot="gif-search-api-key-error"
            className="text-xs text-destructive"
          >
            {errorMessage}
          </p>
        )}
      </form>
    </div>
  );
}
