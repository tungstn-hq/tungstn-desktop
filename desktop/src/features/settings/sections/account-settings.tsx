import { scopedMediaUrl } from "@/shared/media-thumbnail-cache-url";
import { LogoutDialog } from "@/features/auth";
import { openSecuritySetup } from "@/features/verification";
import { useEffect, useState } from "react";
import { ArrowLeftRight, Loader2, LogOut } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { AddAccountDialog } from "@/features/settings/components/add-account-dialog";
import * as profileBridge from "@/core/bridge/profile";
import type { UserProfile } from "@/core/types";
import { SettingsCard } from "@/features/settings/components/settings-card";
import { settings } from "@/features/settings/model/settings-registry";
import { useClientStore } from "@/stores/client-store";
import { useTranslation } from "react-i18next";

export function AccountSettingsSection() {
  const { t } = useTranslation();
  const {
    clientIds,
    activeClientId,
    switchAccount,
  } = useClientStore();
  const [profiles, setProfiles] = useState<Record<string, UserProfile | null>>({});
  const [loadingProfiles, setLoadingProfiles] = useState(false);
  const [logoutTarget, setLogoutTarget] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function loadProfiles() {
      setLoadingProfiles(true);
      try {
        const entries = await Promise.all(
          clientIds.map(async (clientId) => {
            try {
              const profile = await profileBridge.getMyProfile(clientId);
              return [clientId, profile] as const;
            } catch {
              return [clientId, null] as const;
            }
          }),
        );
        if (!cancelled) {
          setProfiles(Object.fromEntries(entries));
        }
      } finally {
        if (!cancelled) {
          setLoadingProfiles(false);
        }
      }
    }

    void loadProfiles();

    return () => {
      cancelled = true;
    };
  }, [clientIds]);

  return (
    <div className="space-y-10">
      <SettingsCard
        setting={settings.account.currentAccounts}
        description={t("settings.account.manage.current.description", {
          defaultValue: "View and manage every logged-in Matrix session on this desktop client.",
        })}
      >
        {loadingProfiles ? (
          <div className="flex items-center gap-2 py-3 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t("settings.account.manage.current.loadingProfiles", {
              defaultValue: "Loading account profiles…",
            })}
          </div>
        ) : null}
        {clientIds.map((clientId) => {
          const profile = profiles[clientId];
          const avatar = scopedMediaUrl(clientId, profile?.avatar_url);
          const displayName = profile?.display_name ?? profile?.user_id ?? clientId;
          const userId = profile?.user_id ?? clientId;
          const deviceId = profile?.device_id ?? null;
          const isActive = activeClientId === clientId;

          return (
            <div
              key={clientId}
              className="flex min-w-0 flex-wrap items-start justify-between gap-4 py-3"
            >
              <div className="flex min-w-0 flex-1 basis-64 items-center gap-3">
                {avatar ? (
                  <img
                    src={avatar}
                    alt={displayName}
                    className="h-12 w-12 shrink-0 rounded-full object-cover"
                  />
                ) : (
                  <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-primary text-sm font-bold text-primary-foreground">
                    {displayName.slice(0, 2).toUpperCase()}
                  </div>
                )}
                <div className="min-w-0 space-y-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-sm font-medium text-foreground">{displayName}</span>
                    {isActive ? (
                      <Badge
                        variant="outline"
                        className="shrink-0 border-primary/30 bg-primary/5 px-1.5 py-0 text-xs font-medium leading-4 text-primary"
                      >
                        {t("settings.account.manage.current.active", { defaultValue: "Active" })}
                      </Badge>
                    ) : null}
                  </div>
                  <div className="break-all text-xs text-muted-foreground">{userId}</div>
                  {deviceId ? (
                    <div className="break-all text-xs text-muted-foreground/70">
                      {t("settings.account.manage.current.device", {
                        defaultValue: "Device: {{deviceId}}",
                        deviceId,
                      })}
                    </div>
                  ) : null}
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {!isActive ? (
                  <Button
                    variant="secondary"
                    onClick={() => {
                      void switchAccount(clientId);
                    }}
                  >
                    <ArrowLeftRight className="h-4 w-4" aria-hidden="true" />
                    {t("settings.account.manage.current.switch", { defaultValue: "Switch" })}
                  </Button>
                ) : null}
                <Button
                  variant="outline"
                  onClick={() => setLogoutTarget(clientId)}
                >
                  <LogOut className="h-4 w-4" aria-hidden="true" />
                  {t("settings.account.manage.current.logOut", { defaultValue: "Log out" })}
                </Button>
              </div>
            </div>
          );
        })}
      </SettingsCard>

      {logoutTarget && (
        <LogoutDialog
          key={logoutTarget}
          clientId={logoutTarget}
          displayName={profiles[logoutTarget]?.display_name ?? profiles[logoutTarget]?.user_id ?? logoutTarget}
          onClose={() => setLogoutTarget(null)}
          onReviewRecovery={(returnFocus) => openSecuritySetup(logoutTarget, "save_recovery", false, returnFocus)}
        />
      )}
      <SettingsCard
        setting={settings.account.addAccount}
        description={t("settings.account.manage.add.description", {
          defaultValue: "Log into another homeserver without leaving the current session.",
        })}
      >
        <AddAccountDialog />
      </SettingsCard>
    </div>
  );
}
