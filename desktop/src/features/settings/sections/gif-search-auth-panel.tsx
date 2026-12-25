import * as RadioGroupPrimitive from "@radix-ui/react-radio-group";
import {
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  TriangleAlert,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { StatusPanel } from "@/components/ui/status-panel";
import {
  clearGifSearchApiKey,
  getGifSearchAuthStatus,
  setGifSearchApiKey,
  setGifSearchAuthMode,
} from "@/core/bridge/media";
import type { GifSearchAuthMode, GifSearchAuthStatus } from "@/core/types";
import { settings, settingTargetId } from "@/features/settings/model/settings-registry";
import {
  clearGifCategoryCache,
  parseHttpsGifSearchBaseUrl,
} from "@/features/timeline";
import { cn } from "@/lib/utils";

interface GifSearchAuthPanelProps {
  clientId: string | null;
  savedGifSearchUrl: string | null;
  disabled: boolean;
}

const RADIO_ITEM_CLASS =
  "flex cursor-pointer items-center justify-center rounded-md px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors motion-reduce:transition-none hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:bg-background data-[state=checked]:text-foreground data-[state=checked]:shadow-sm";

function scheduleFocus(resolveTarget: () => HTMLElement | null): void {
  const run = () => {
    resolveTarget()?.focus();
  };
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(run);
  } else {
    queueMicrotask(run);
  }
}

function getSwitchSuccessMessage(
  t: TFunction,
  targetMode: "none" | "matrix_openid",
  hadSavedKey: boolean,
): string {
  if (targetMode === "matrix_openid") {
    if (hadSavedKey) {
      return t("settings.general.thirdParty.gifSearchAuth.switchedToMatrixRemovedKey", {
        defaultValue: "Switched to Matrix authentication and removed saved API key.",
      });
    }
    return t("settings.general.thirdParty.gifSearchAuth.switchedToMatrix", {
      defaultValue: "Switched to Matrix authentication.",
    });
  }
  if (hadSavedKey) {
    return t("settings.general.thirdParty.gifSearchAuth.switchedToNoneRemovedKey", {
      defaultValue: "Disabled GIF search authentication and removed saved API key.",
    });
  }
  return t("settings.general.thirdParty.gifSearchAuth.switchedToNone", {
    defaultValue: "Switched to no authentication.",
  });
}

function getApiKeyHelperText(
  t: TFunction,
  options: {
    parsedBaseUrl: string | null;
    configuredMode: GifSearchAuthMode;
    isReplacing: boolean;
    hasDraft: boolean;
  },
): string {
  const { parsedBaseUrl, configuredMode, isReplacing, hasDraft } = options;
  if (!parsedBaseUrl) {
    return t("settings.general.thirdParty.gifSearchApiKey.httpsUrlRequired", {
      defaultValue: "Save a public https:// GIF search URL above before storing an API key.",
    });
  }
  if (configuredMode === "matrix_openid") {
    return t("settings.general.thirdParty.gifSearchAuth.matrixStaysActiveHint", {
      defaultValue: "Matrix authentication stays active until you save an API key.",
    });
  }
  if (isReplacing && !hasDraft) {
    return t("settings.general.thirdParty.gifSearchAuth.currentKeyStaysActiveHint", {
      defaultValue: "Your current saved key remains active until you save a new one.",
    });
  }
  if (hasDraft) {
    return t("settings.general.thirdParty.gifSearchAuth.unsavedDraftHint", {
      defaultValue: "Not saved yet — select Save to store this key encrypted for {{url}}.",
      url: parsedBaseUrl,
    });
  }
  return t("settings.general.thirdParty.gifSearchAuth.encryptedPerAccountHint", {
    defaultValue: "Stored encrypted per account and bound to {{url}}.",
    url: parsedBaseUrl,
  });
}

function GifSearchAuthBadge({
  isInitialLoading,
  hasLoadError,
  hasUnsavedDraft,
  configuredMode,
  selectedMode,
  apiKeyConfigured,
  apiKeyMatchesSavedUrl,
  hasValidHttpsUrl,
}: {
  isInitialLoading: boolean;
  hasLoadError: boolean;
  hasUnsavedDraft: boolean;
  configuredMode: GifSearchAuthMode;
  selectedMode: GifSearchAuthMode;
  apiKeyConfigured: boolean;
  apiKeyMatchesSavedUrl: boolean;
  hasValidHttpsUrl: boolean;
}) {
  const { t } = useTranslation();

  if (isInitialLoading) {
    return (
      <Badge data-slot="gif-search-auth-badge" variant="secondary" className="gap-1">
        <Loader2
          className="h-3 w-3 animate-spin motion-reduce:animate-none"
          aria-hidden="true"
        />
        {t("settings.general.thirdParty.gifSearchAuth.badge.checking", {
          defaultValue: "Checking…",
        })}
      </Badge>
    );
  }
  if (hasLoadError) {
    return (
      <Badge data-slot="gif-search-auth-badge" variant="destructive">
        {t("settings.general.thirdParty.gifSearchAuth.badge.unavailable", {
          defaultValue: "Unavailable",
        })}
      </Badge>
    );
  }
  if (hasUnsavedDraft) {
    return (
      <Badge
        data-slot="gif-search-auth-badge"
        variant="outline"
        className="border-warning/30 bg-warning/10 text-warning"
      >
        {t("settings.general.thirdParty.gifSearchAuth.badge.unsaved", {
          defaultValue: "Unsaved",
        })}
      </Badge>
    );
  }
  if (configuredMode === "api_key" && apiKeyConfigured) {
    if (apiKeyMatchesSavedUrl) {
      return (
        <Badge
          data-slot="gif-search-auth-badge"
          variant="outline"
          className="gap-1 border-success/30 bg-success/10 text-success"
        >
          <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
          {t("settings.general.thirdParty.gifSearchAuth.badge.saved", {
            defaultValue: "Saved",
          })}
        </Badge>
      );
    }
    return (
      <Badge
        data-slot="gif-search-auth-badge"
        variant="outline"
        className="gap-1 border-warning/30 bg-warning/10 text-warning"
      >
        <TriangleAlert className="h-3 w-3" aria-hidden="true" />
        {t("settings.general.thirdParty.gifSearchAuth.badge.urlMismatch", {
          defaultValue: "URL mismatch",
        })}
      </Badge>
    );
  }
  if (configuredMode === "matrix_openid") {
    if (!hasValidHttpsUrl) {
      return (
        <Badge
          data-slot="gif-search-auth-badge"
          variant="outline"
          className="gap-1 border-warning/30 bg-warning/10 text-warning"
        >
          <TriangleAlert className="h-3 w-3" aria-hidden="true" />
          {t("settings.general.thirdParty.gifSearchAuth.badge.httpsRequired", {
            defaultValue: "HTTPS required",
          })}
        </Badge>
      );
    }
    return (
      <Badge
        data-slot="gif-search-auth-badge"
        variant="outline"
        className="gap-1 border-success/30 bg-success/10 text-success"
      >
        <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
        {t("settings.general.thirdParty.gifSearchAuth.badge.matrixActive", {
          defaultValue: "Matrix active",
        })}
      </Badge>
    );
  }
  if (selectedMode === "api_key" && !apiKeyConfigured) {
    return (
      <Badge data-slot="gif-search-auth-badge" variant="secondary">
        {t("settings.general.thirdParty.gifSearchAuth.badge.notSet", {
          defaultValue: "Not set",
        })}
      </Badge>
    );
  }
  return (
    <Badge data-slot="gif-search-auth-badge" variant="secondary">
      {t("settings.general.thirdParty.gifSearchAuth.badge.noAuth", {
        defaultValue: "No auth",
      })}
    </Badge>
  );
}

function ModeSwitchConfirmBanner({
  pendingSwitchMode,
  urlLabel,
  disabled,
  isBusy,
  isSwitchingMode,
  onConfirm,
  onCancel,
}: {
  pendingSwitchMode: "none" | "matrix_openid";
  urlLabel: string;
  disabled: boolean;
  isBusy: boolean;
  isSwitchingMode: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const isMatrixTarget = pendingSwitchMode === "matrix_openid";

  const confirmActionLabel = isMatrixTarget
    ? t("settings.general.thirdParty.gifSearchAuth.confirmSwitchMatrixAction", {
      defaultValue: "Switch to Matrix & remove key",
    })
    : t("settings.general.thirdParty.gifSearchAuth.confirmSwitchNoneAction", {
      defaultValue: "Remove key & disable auth",
    });

  const confirmBody = isMatrixTarget
    ? t("settings.general.thirdParty.gifSearchAuth.confirmSwitchMatrixBody", {
      defaultValue:
        "Switching to Matrix authentication will permanently remove your saved API key for {{url}} (saved keys cannot be viewed again).",
      url: urlLabel,
    })
    : t("settings.general.thirdParty.gifSearchAuth.confirmSwitchNoneBody", {
      defaultValue:
        "Switching to No authentication will permanently remove your saved API key for {{url}}.",
      url: urlLabel,
    });

  return (
    <StatusPanel
      variant="warning"
      layout="banner"
      data-slot="gif-search-auth-confirm-banner"
      className="rounded-md"
      action={(
        <>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={disabled || isBusy}
            onClick={onConfirm}
          >
            {isSwitchingMode && (
              <Loader2
                className="mr-1.5 h-3.5 w-3.5 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            )}
            {confirmActionLabel}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={isBusy}
            onClick={onCancel}
          >
            {t("common.cancel", { defaultValue: "Cancel" })}
          </Button>
        </>
      )}
    >
      <p className="text-xs text-foreground">{confirmBody}</p>
    </StatusPanel>
  );
}

function MatrixAuthDetails({
  hasValidHttpsUrl,
  showLegacyUnusedKey,
  boundUrl,
  disabled,
  isBusy,
  isClearingApiKey,
  onClearApiKey,
}: {
  hasValidHttpsUrl: boolean;
  showLegacyUnusedKey: boolean;
  boundUrl: string | null;
  disabled: boolean;
  isBusy: boolean;
  isClearingApiKey: boolean;
  onClearApiKey: () => void;
}) {
  const { t } = useTranslation();

  const removeButtonLabel = isClearingApiKey
    ? t("settings.general.thirdParty.gifSearchAuth.removing", {
      defaultValue: "Removing…",
    })
    : t("settings.general.thirdParty.gifSearchAuth.removeUnusedKey", {
      defaultValue: "Remove unused key",
    });

  const legacyBody = boundUrl
    ? t("settings.general.thirdParty.gifSearchAuth.legacyUnusedKeyBody", {
      defaultValue:
        "An inactive API key from an earlier version is stored for {{url}} and unused while Matrix authentication is active.",
      url: boundUrl,
    })
    : t("settings.general.thirdParty.gifSearchAuth.legacyUnusedKeyBodyUnknown", {
      defaultValue:
        "An inactive API key from an earlier version is stored and unused while Matrix authentication is active.",
    });

  return (
    <div className="space-y-2.5">
      <p className="text-xs text-muted-foreground">
        {t("settings.general.thirdParty.gifSearchAuth.matrixDescription", {
          defaultValue:
            "Sends a short-lived Matrix OpenID token to your HTTPS endpoint to prove your account identity. Your Matrix password and session token are never shared.",
        })}
      </p>
      {!hasValidHttpsUrl && (
        <StatusPanel
          variant="warning"
          data-slot="gif-search-matrix-https-warning"
          className="rounded-md"
        >
          <p className="text-xs text-foreground">
            {t("settings.general.thirdParty.gifSearchMatrixAuth.httpsRequiredHint", {
              defaultValue:
                "Matrix authentication requires a public https:// GIF search URL and will not send tokens over http://.",
            })}
          </p>
        </StatusPanel>
      )}
      {showLegacyUnusedKey && (
        <StatusPanel
          variant="warning"
          data-slot="gif-search-legacy-key-banner"
          className="rounded-md"
          action={(
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled || isBusy}
              onClick={onClearApiKey}
            >
              {isClearingApiKey && (
                <Loader2
                  className="mr-1.5 h-3.5 w-3.5 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              )}
              {removeButtonLabel}
            </Button>
          )}
        >
          <p className="text-xs text-foreground">{legacyBody}</p>
        </StatusPanel>
      )}
    </div>
  );
}

function ConfiguredApiKeySection({
  apiKeyMatchesSavedUrl,
  boundUrl,
  parsedBaseUrl,
  disabled,
  isBusy,
  isClearingApiKey,
  replaceButtonRef,
  onStartReplace,
  onClearApiKey,
}: {
  apiKeyMatchesSavedUrl: boolean;
  boundUrl: string | null;
  parsedBaseUrl: string | null;
  disabled: boolean;
  isBusy: boolean;
  isClearingApiKey: boolean;
  replaceButtonRef: RefObject<HTMLButtonElement | null>;
  onStartReplace: () => void;
  onClearApiKey: () => void;
}) {
  const { t } = useTranslation();

  const clearButtonLabel = isClearingApiKey
    ? t("settings.general.thirdParty.gifSearchAuth.clearing", {
      defaultValue: "Clearing…",
    })
    : t("settings.general.thirdParty.gifSearchApiKey.clear", {
      defaultValue: "Clear key",
    });

  const actions = (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
      <Button
        ref={replaceButtonRef}
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled || isBusy || !parsedBaseUrl}
        onClick={onStartReplace}
      >
        {t("settings.general.thirdParty.gifSearchApiKey.replace", {
          defaultValue: "Replace key",
        })}
      </Button>
      <Button
        type="button"
        variant="destructive-ghost"
        size="sm"
        disabled={disabled || isBusy}
        onClick={onClearApiKey}
      >
        {isClearingApiKey && (
          <Loader2
            className="mr-1.5 h-3.5 w-3.5 animate-spin motion-reduce:animate-none"
            aria-hidden="true"
          />
        )}
        {clearButtonLabel}
      </Button>
    </div>
  );

  if (apiKeyMatchesSavedUrl) {
    return (
      <div
        data-slot="gif-search-configured-key-card"
        className="flex flex-wrap items-center justify-between gap-3"
      >
        <div className="flex min-w-0 items-start gap-2.5">
          <KeyRound
            className="mt-0.5 h-4 w-4 shrink-0 text-success"
            aria-hidden="true"
          />
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-foreground">
                {t("settings.general.thirdParty.gifSearchAuth.apiKeySavedHeading", {
                  defaultValue: "API key saved",
                })}
              </span>
              <span
                aria-hidden="true"
                className="select-none font-mono text-xs tracking-widest text-muted-foreground"
              >
                ••••••••••••
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              {t("settings.general.thirdParty.gifSearchAuth.writeOnlyBoundPrefix", {
                defaultValue: "Write-only · Bound to",
              })}{" "}
              <span className="break-all font-mono text-foreground/90">
                {boundUrl ?? parsedBaseUrl ?? ""}
              </span>
            </p>
          </div>
        </div>
        {actions}
      </div>
    );
  }

  const mismatchBody = boundUrl
    ? t("settings.general.thirdParty.gifSearchApiKey.urlMismatch", {
      defaultValue:
        "Saved API key is bound to {{url}} and will not be sent to the current URL. GIF search will not authenticate until replaced or cleared.",
      url: boundUrl,
    })
    : t("settings.general.thirdParty.gifSearchApiKey.urlMismatchUnknown", {
      defaultValue:
        "Saved API key is bound to a different URL and will not be sent to the current URL. GIF search will not authenticate until replaced or cleared.",
    });

  return (
    <StatusPanel
      variant="warning"
      data-slot="gif-search-url-mismatch-panel"
      className="rounded-md"
      action={actions}
    >
      <p className="text-xs text-foreground">{mismatchBody}</p>
    </StatusPanel>
  );
}

function ApiKeyEntryForm({
  helperId,
  helperText,
  inputRef,
  apiKeyDraft,
  showDraftKey,
  isReplacing,
  showCancel,
  inputDisabled,
  canSave,
  isBusy,
  isSavingApiKey,
  hasError,
  onSubmit,
  onInputKeyDown,
  onDraftChange,
  onToggleShowDraftKey,
  onCancel,
}: {
  helperId: string;
  helperText: string;
  inputRef: RefObject<HTMLInputElement | null>;
  apiKeyDraft: string;
  showDraftKey: boolean;
  isReplacing: boolean;
  showCancel: boolean;
  inputDisabled: boolean;
  canSave: boolean;
  isBusy: boolean;
  isSavingApiKey: boolean;
  hasError: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onInputKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  onDraftChange: (value: string) => void;
  onToggleShowDraftKey: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();

  const inputPlaceholder = isReplacing
    ? t("settings.general.thirdParty.gifSearchApiKey.replacePlaceholder", {
      defaultValue: "Enter new API key to replace saved key",
    })
    : t("settings.general.thirdParty.gifSearchApiKey.inputPlaceholder", {
      defaultValue: "Enter API key",
    });

  const saveLabel = isReplacing
    ? t("settings.general.thirdParty.gifSearchAuth.saveNewKey", {
      defaultValue: "Save new key",
    })
    : t("settings.general.thirdParty.gifSearchApiKey.save", {
      defaultValue: "Save key",
    });

  const submitButtonText = isSavingApiKey
    ? t("settings.general.thirdParty.gifSearchAuth.saving", {
      defaultValue: "Saving…",
    })
    : saveLabel;

  const toggleAriaLabel = showDraftKey
    ? t("settings.general.thirdParty.gifSearchAuth.hideDraftKey", {
      defaultValue: "Hide API key",
    })
    : t("settings.general.thirdParty.gifSearchAuth.showDraftKey", {
      defaultValue: "Show API key",
    });

  return (
    <form onSubmit={onSubmit} className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[14rem] flex-1">
          <Input
            ref={inputRef}
            type={showDraftKey ? "text" : "password"}
            autoComplete="off"
            spellCheck={false}
            value={apiKeyDraft}
            disabled={inputDisabled}
            placeholder={inputPlaceholder}
            aria-label={t("settings.general.thirdParty.gifSearchApiKey.inputAria", {
              defaultValue: "GIF search API key",
            })}
            aria-describedby={helperId}
            aria-invalid={hasError ? "true" : undefined}
            className="h-9 w-full pr-9"
            onKeyDown={onInputKeyDown}
            onChange={(event) => onDraftChange(event.target.value)}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={inputDisabled}
            aria-label={toggleAriaLabel}
            aria-pressed={showDraftKey}
            onClick={onToggleShowDraftKey}
            className="absolute right-1 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
          >
            {showDraftKey ? (
              <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <Eye className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </Button>
        </div>
        <Button
          type="submit"
          variant={apiKeyDraft.trim() ? "default" : "outline"}
          size="sm"
          disabled={!canSave}
        >
          {isSavingApiKey && (
            <Loader2
              className="mr-1.5 h-3.5 w-3.5 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
          )}
          {submitButtonText}
        </Button>
        {showCancel && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={isBusy}
            onClick={onCancel}
          >
            {t("common.cancel", { defaultValue: "Cancel" })}
          </Button>
        )}
      </div>

      <p id={helperId} className="text-xs text-muted-foreground">
        {helperText}
      </p>
    </form>
  );
}

export function GifSearchAuthPanel({
  clientId,
  savedGifSearchUrl,
  disabled,
}: GifSearchAuthPanelProps) {
  const { t } = useTranslation();
  const legendId = useId();
  const helperId = useId();

  const [authStatusState, setAuthStatusState] = useState<{
    clientId: string;
    status: GifSearchAuthStatus;
  } | null>(null);
  const [isLoadingStatus, setIsLoadingStatus] = useState(false);
  const [statusLoadError, setStatusLoadError] = useState<string | null>(null);
  const [statusReloadToken, setStatusReloadToken] = useState(0);

  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [showDraftKey, setShowDraftKey] = useState(false);
  const [isReplacing, setIsReplacing] = useState(false);
  const [isSelectingApiKey, setIsSelectingApiKey] = useState(false);
  const [pendingSwitchMode, setPendingSwitchMode] = useState<"none" | "matrix_openid" | null>(null);

  const [isSavingApiKey, setIsSavingApiKey] = useState(false);
  const [isClearingApiKey, setIsClearingApiKey] = useState(false);
  const [isSwitchingMode, setIsSwitchingMode] = useState(false);

  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [recentAction, setRecentAction] = useState<string | null>(null);

  const fieldsetRef = useRef<HTMLFieldSetElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const replaceButtonRef = useRef<HTMLButtonElement | null>(null);
  const statusRequestIdRef = useRef(0);
  const mutationRequestIdRef = useRef(0);
  const activeClientIdRef = useRef(clientId);
  const mountedRef = useRef(true);

  activeClientIdRef.current = clientId;

  const parsedBase = useMemo(
    () => (savedGifSearchUrl ? parseHttpsGifSearchBaseUrl(savedGifSearchUrl) : null),
    [savedGifSearchUrl],
  );

  const wipeDraftInput = useCallback(() => {
    setApiKeyDraft("");
    setShowDraftKey(false);
    if (inputRef.current) {
      inputRef.current.value = "";
    }
  }, []);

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
    wipeDraftInput();
    setAuthStatusState(null);
    setIsReplacing(false);
    setIsSelectingApiKey(false);
    setPendingSwitchMode(null);
    setErrorMessage(null);
    setRecentAction(null);
    setStatusLoadError(null);
    setIsSavingApiKey(false);
    setIsClearingApiKey(false);
    setIsSwitchingMode(false);
  }, [clientId, wipeDraftInput]);

  useEffect(() => {
    statusRequestIdRef.current += 1;
    const requestId = statusRequestIdRef.current;

    if (!clientId) {
      setAuthStatusState(null);
      setIsLoadingStatus(false);
      setStatusLoadError(null);
      return;
    }

    let cancelled = false;
    setIsLoadingStatus(true);
    setStatusLoadError(null);
    void getGifSearchAuthStatus(clientId)
      .then((nextStatus) => {
        if (cancelled || !mountedRef.current || statusRequestIdRef.current !== requestId) return;
        setAuthStatusState({ clientId, status: nextStatus });
        setStatusLoadError(null);
      })
      .catch((error: unknown) => {
        if (cancelled || !mountedRef.current || statusRequestIdRef.current !== requestId) return;
        setAuthStatusState(null);
        setStatusLoadError(
          error instanceof Error && error.message
            ? error.message
            : t("settings.general.thirdParty.gifSearchAuth.loadFailed", {
              defaultValue: "Could not load GIF search authentication status.",
            }),
        );
      })
      .finally(() => {
        if (!cancelled && mountedRef.current && statusRequestIdRef.current === requestId) {
          setIsLoadingStatus(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [clientId, savedGifSearchUrl, statusReloadToken, t]);

  const authStatus = authStatusState?.clientId === clientId ? authStatusState.status : null;
  const isInitialLoading = Boolean(clientId && !authStatus && statusLoadError === null);
  const configuredMode: GifSearchAuthMode = authStatus?.configuredMode ?? "none";
  const apiKeyConfigured = authStatus?.apiKeyConfigured === true;
  const apiKeyMatchesSavedUrl = authStatus?.apiKeyMatchesSavedUrl === true;
  const boundUrl = authStatus?.apiKeyBoundBaseUrl ?? null;

  let selectedMode: GifSearchAuthMode = configuredMode;
  if (pendingSwitchMode !== null) {
    selectedMode = pendingSwitchMode;
  } else if (isSelectingApiKey) {
    selectedMode = "api_key";
  }

  const isBusy = isSavingApiKey || isClearingApiKey || isSwitchingMode;
  const isRadioDisabled = disabled || isBusy || statusLoadError !== null || isInitialLoading;
  const isFormVisible =
    selectedMode === "api_key"
    && (!apiKeyConfigured || configuredMode !== "api_key" || isReplacing);

  const hasUnsavedDraft = isFormVisible && apiKeyDraft.trim() !== "";
  const canSave = Boolean(
    clientId
    && !disabled
    && !isBusy
    && parsedBase
    && apiKeyDraft.trim() !== "",
  );

  const focusCheckedRadio = useCallback(() => {
    scheduleFocus(() =>
      fieldsetRef.current?.querySelector<HTMLElement>('[role="radio"][data-state="checked"]')
      ?? fieldsetRef.current,
    );
  }, []);

  const announceSuccess = useCallback((message: string) => {
    setRecentAction(message);
    toast.success(message);
  }, []);

  const handleRetryStatus = () => {
    setStatusReloadToken((token) => token + 1);
  };

  const commitAuthMode = async (targetMode: "none" | "matrix_openid") => {
    if (!clientId || disabled || isBusy) return;
    const targetClientId = clientId;
    const hadSavedKey = apiKeyConfigured;

    mutationRequestIdRef.current += 1;
    const requestId = mutationRequestIdRef.current;
    setIsSwitchingMode(true);
    setErrorMessage(null);
    setRecentAction(null);
    try {
      const nextStatus = await setGifSearchAuthMode(targetClientId, targetMode);
      clearGifCategoryCache(targetClientId);
      if (
        !mountedRef.current
        || mutationRequestIdRef.current !== requestId
        || activeClientIdRef.current !== targetClientId
      ) {
        return;
      }
      statusRequestIdRef.current += 1;
      setAuthStatusState({ clientId: targetClientId, status: nextStatus });
      wipeDraftInput();
      setIsReplacing(false);
      setIsSelectingApiKey(false);
      setPendingSwitchMode(null);
      setErrorMessage(null);
      announceSuccess(getSwitchSuccessMessage(t, targetMode, hadSavedKey));
      focusCheckedRadio();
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
          : t("settings.general.thirdParty.gifSearchAuth.switchFailed", {
            defaultValue: "Could not update GIF search authentication mode.",
          }),
      );
    } finally {
      if (mountedRef.current && mutationRequestIdRef.current === requestId) {
        setIsSwitchingMode(false);
      }
    }
  };

  const handleModeSelection = (value: string) => {
    if (value !== "none" && value !== "api_key" && value !== "matrix_openid") return;
    if (isRadioDisabled) return;

    setErrorMessage(null);
    setRecentAction(null);

    if (value === configuredMode) {
      setPendingSwitchMode(null);
      setIsSelectingApiKey(false);
      if (value !== "api_key") {
        wipeDraftInput();
        setIsReplacing(false);
      }
      return;
    }

    if (value === "api_key") {
      setPendingSwitchMode(null);
      setIsSelectingApiKey(true);
      setIsReplacing(false);
      wipeDraftInput();
      return;
    }

    setIsSelectingApiKey(false);
    wipeDraftInput();
    setIsReplacing(false);

    if (configuredMode === "api_key" && apiKeyConfigured) {
      setPendingSwitchMode(value);
      return;
    }

    void commitAuthMode(value);
  };

  const handleCancelModeSwitch = () => {
    setPendingSwitchMode(null);
    setErrorMessage(null);
    focusCheckedRadio();
  };

  const handleStartReplace = () => {
    if (disabled || isBusy || !parsedBase) return;
    setErrorMessage(null);
    setRecentAction(null);
    setPendingSwitchMode(null);
    wipeDraftInput();
    setIsReplacing(true);
    scheduleFocus(() => inputRef.current);
  };

  const handleCancelApiKeyForm = () => {
    const wasReplacing = isReplacing;
    wipeDraftInput();
    setIsReplacing(false);
    setIsSelectingApiKey(false);
    setErrorMessage(null);
    if (wasReplacing) {
      scheduleFocus(() => replaceButtonRef.current);
    } else {
      focusCheckedRadio();
    }
  };

  const handleSaveApiKey = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSave || !clientId || !parsedBase) return;
    const targetClientId = clientId;
    const trimmedDraft = apiKeyDraft.trim();
    if (!trimmedDraft) return;
    const wasReplacing = isReplacing;

    mutationRequestIdRef.current += 1;
    const requestId = mutationRequestIdRef.current;
    setIsSavingApiKey(true);
    setErrorMessage(null);
    setRecentAction(null);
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
      setAuthStatusState({ clientId: targetClientId, status: nextStatus });
      wipeDraftInput();
      setIsReplacing(false);
      setIsSelectingApiKey(false);
      setPendingSwitchMode(null);
      setErrorMessage(null);
      const savedUrl = nextStatus.apiKeyBoundBaseUrl ?? parsedBase.baseUrl;
      const confirmation = wasReplacing
        ? t("settings.general.thirdParty.gifSearchAuth.apiKeyUpdated", {
          defaultValue: "API key updated.",
        })
        : t("settings.general.thirdParty.gifSearchAuth.apiKeySavedForUrl", {
          defaultValue: "API key saved for {{url}}.",
          url: savedUrl,
        });
      announceSuccess(confirmation);
      scheduleFocus(() => replaceButtonRef.current ?? fieldsetRef.current);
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
    if (!clientId || disabled || isBusy || !apiKeyConfigured) return;
    const targetClientId = clientId;
    const wasMatrixMode = configuredMode === "matrix_openid";

    mutationRequestIdRef.current += 1;
    const requestId = mutationRequestIdRef.current;
    setIsClearingApiKey(true);
    setErrorMessage(null);
    setRecentAction(null);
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
      setAuthStatusState({ clientId: targetClientId, status: nextStatus });
      wipeDraftInput();
      setIsReplacing(false);
      setIsSelectingApiKey(false);
      setPendingSwitchMode(null);
      setErrorMessage(null);
      const confirmation = wasMatrixMode
        ? t("settings.general.thirdParty.gifSearchAuth.unusedKeyRemoved", {
          defaultValue: "Unused API key removed.",
        })
        : t("settings.general.thirdParty.gifSearchAuth.apiKeyCleared", {
          defaultValue: "API key cleared.",
        });
      announceSuccess(confirmation);
      focusCheckedRadio();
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

  const handleFieldsetKeyDown = (event: KeyboardEvent<HTMLFieldSetElement>) => {
    if (event.key !== "Escape") return;
    if (pendingSwitchMode !== null) {
      event.preventDefault();
      event.stopPropagation();
      handleCancelModeSwitch();
    }
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Escape") return;
    if (isReplacing || isSelectingApiKey) {
      event.preventDefault();
      event.stopPropagation();
      handleCancelApiKeyForm();
    }
  };

  const helperText = getApiKeyHelperText(t, {
    parsedBaseUrl: parsedBase?.baseUrl ?? null,
    configuredMode,
    isReplacing,
    hasDraft: apiKeyDraft.trim() !== "",
  });

  const renderInsetBody = () => {
    if (isInitialLoading) {
      return (
        <div
          data-slot="gif-search-auth-loading"
          className="flex items-center gap-2 text-xs text-muted-foreground"
        >
          <Loader2
            className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none"
            aria-hidden="true"
          />
          <span>
            {t("settings.general.thirdParty.gifSearchAuth.badge.checking", {
              defaultValue: "Checking…",
            })}
          </span>
        </div>
      );
    }
    if (pendingSwitchMode !== null) {
      return (
        <ModeSwitchConfirmBanner
          pendingSwitchMode={pendingSwitchMode}
          urlLabel={boundUrl ?? savedGifSearchUrl ?? ""}
          disabled={disabled}
          isBusy={isBusy}
          isSwitchingMode={isSwitchingMode}
          onConfirm={() => { void commitAuthMode(pendingSwitchMode); }}
          onCancel={handleCancelModeSwitch}
        />
      );
    }
    if (selectedMode === "none") {
      return (
        <p className="text-xs text-muted-foreground">
          {t("settings.general.thirdParty.gifSearchAuth.noneDescription", {
            defaultValue:
              "Send requests without authentication. Use this for public endpoints or open self-hosted proxies.",
          })}
        </p>
      );
    }
    if (selectedMode === "matrix_openid") {
      return (
        <MatrixAuthDetails
          hasValidHttpsUrl={Boolean(parsedBase)}
          showLegacyUnusedKey={configuredMode === "matrix_openid" && apiKeyConfigured}
          boundUrl={boundUrl}
          disabled={disabled}
          isBusy={isBusy}
          isClearingApiKey={isClearingApiKey}
          onClearApiKey={() => { void handleClearApiKey(); }}
        />
      );
    }
    if (configuredMode === "api_key" && apiKeyConfigured && !isReplacing) {
      return (
        <ConfiguredApiKeySection
          apiKeyMatchesSavedUrl={apiKeyMatchesSavedUrl}
          boundUrl={boundUrl}
          parsedBaseUrl={parsedBase?.baseUrl ?? null}
          disabled={disabled}
          isBusy={isBusy}
          isClearingApiKey={isClearingApiKey}
          replaceButtonRef={replaceButtonRef}
          onStartReplace={handleStartReplace}
          onClearApiKey={() => { void handleClearApiKey(); }}
        />
      );
    }
    return (
      <ApiKeyEntryForm
        helperId={helperId}
        helperText={helperText}
        inputRef={inputRef}
        apiKeyDraft={apiKeyDraft}
        showDraftKey={showDraftKey}
        isReplacing={isReplacing}
        showCancel={isReplacing || isSelectingApiKey}
        inputDisabled={!clientId || disabled || isBusy || !parsedBase}
        canSave={canSave}
        isBusy={isBusy}
        isSavingApiKey={isSavingApiKey}
        hasError={Boolean(errorMessage)}
        onSubmit={(event) => { void handleSaveApiKey(event); }}
        onInputKeyDown={handleInputKeyDown}
        onDraftChange={(nextValue) => {
          setApiKeyDraft(nextValue);
          if (errorMessage) setErrorMessage(null);
          if (recentAction) setRecentAction(null);
        }}
        onToggleShowDraftKey={() => setShowDraftKey((visible) => !visible)}
        onCancel={handleCancelApiKeyForm}
      />
    );
  };

  const renderPanelContent = () => {
    if (!clientId) {
      return (
        <p
          data-slot="gif-search-auth-signed-out"
          className="text-xs text-muted-foreground"
        >
          {t("settings.general.thirdParty.gifSearchAuth.signedOut", {
            defaultValue: "Sign in to configure GIF search authentication.",
          })}
        </p>
      );
    }
    if (statusLoadError !== null) {
      return (
        <StatusPanel
          variant="error"
          data-slot="gif-search-auth-load-error"
          className="rounded-md"
          action={(
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled || isLoadingStatus}
              onClick={handleRetryStatus}
            >
              {t("common.retry", { defaultValue: "Retry" })}
            </Button>
          )}
        >
          <p className="text-xs text-foreground">{statusLoadError}</p>
        </StatusPanel>
      );
    }
    return (
      <div
        data-slot="gif-search-auth-inset"
        className="space-y-2.5 rounded-lg border border-border/70 bg-background/40 p-3"
      >
        {renderInsetBody()}
      </div>
    );
  };

  const panelTitle = t("settings.general.thirdParty.gifSearchAuth.title", {
    defaultValue: "GIF Search Authentication",
  });

  return (
    <fieldset
      ref={fieldsetRef}
      data-slot="gif-search-auth-panel"
      data-setting-id={settingTargetId(settings.general.gifSearchAuth)}
      tabIndex={-1}
      aria-labelledby={legendId}
      aria-disabled={!clientId || disabled || undefined}
      onKeyDown={handleFieldsetKeyDown}
      className={cn(
        "space-y-3 rounded-lg py-3 outline-none transition-[box-shadow] motion-reduce:transition-none data-[setting-focused=true]:ring-2 data-[setting-focused=true]:ring-ring/40",
        disabled && "opacity-60",
      )}
    >
      <legend className="flex w-full flex-wrap items-center justify-between gap-2 text-sm font-medium text-foreground">
        <span id={legendId}>{panelTitle}</span>
        <GifSearchAuthBadge
          isInitialLoading={isInitialLoading}
          hasLoadError={statusLoadError !== null}
          hasUnsavedDraft={hasUnsavedDraft}
          configuredMode={configuredMode}
          selectedMode={selectedMode}
          apiKeyConfigured={apiKeyConfigured}
          apiKeyMatchesSavedUrl={apiKeyMatchesSavedUrl}
          hasValidHttpsUrl={Boolean(parsedBase)}
        />
      </legend>

      <RadioGroupPrimitive.Root
        value={selectedMode}
        onValueChange={handleModeSelection}
        aria-label={panelTitle}
        className="grid grid-cols-3 gap-1 rounded-lg border border-border/70 bg-muted/40 p-1"
      >
        <RadioGroupPrimitive.Item
          value="none"
          disabled={isRadioDisabled}
          className={RADIO_ITEM_CLASS}
        >
          {t("settings.general.thirdParty.gifSearchAuth.modes.none", {
            defaultValue: "None",
          })}
        </RadioGroupPrimitive.Item>
        <RadioGroupPrimitive.Item
          value="api_key"
          disabled={!clientId || isRadioDisabled}
          className={RADIO_ITEM_CLASS}
        >
          {t("settings.general.thirdParty.gifSearchAuth.modes.apiKey", {
            defaultValue: "API key",
          })}
        </RadioGroupPrimitive.Item>
        <RadioGroupPrimitive.Item
          value="matrix_openid"
          disabled={!clientId || isRadioDisabled}
          className={RADIO_ITEM_CLASS}
        >
          {t("settings.general.thirdParty.gifSearchAuth.modes.matrix", {
            defaultValue: "Matrix",
          })}
        </RadioGroupPrimitive.Item>
      </RadioGroupPrimitive.Root>

      {renderPanelContent()}

      {recentAction && (
        <p
          role="status"
          aria-live="polite"
          data-slot="gif-search-auth-confirmation"
          className="text-xs text-success"
        >
          {recentAction}
        </p>
      )}

      {errorMessage && (
        <p
          role="alert"
          data-slot="gif-search-auth-error"
          className="text-xs text-destructive"
        >
          {errorMessage}
        </p>
      )}
    </fieldset>
  );
}
