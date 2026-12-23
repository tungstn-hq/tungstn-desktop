import { Loader2, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  EmojiCacheStats,
  UserProfile,
} from "@/core/types";
import { Button } from "@/components/ui/button";
import { SettingsCard } from "@/features/settings/components/settings-card";
import { settings } from "@/features/settings/model/settings-registry";
import {
  formatBytes,
} from "./account-developer-settings-model";

export function AccountDebugSettingsCard({
  isLoading,
  error,
  profile,
  selectedClientId,
}: {
  isLoading: boolean;
  error: string | null;
  profile: UserProfile | null;
  selectedClientId: string;
}) {
  const { t } = useTranslation();
  return (
    <SettingsCard
      setting={settings.account.accountDebug}
      description={t("settings.account.developer.accountDebug.description", {
        defaultValue: "Developer-facing account metadata mirrored from the active Matrix session.",
      })}
    >
      {isLoading ? (
        <div className="flex items-center gap-2 py-3 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t("settings.account.developer.accountDebug.loading", {
            defaultValue: "Loading account debug state…",
          })}
        </div>
      ) : null}

      {error ? (
        <div className="rounded-lg bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {error}
        </div>
      ) : null}

      {!isLoading && profile ? (
        <>
          <dl className="grid gap-3 md:grid-cols-2">
            <DebugField label={t("settings.account.developer.fields.clientId", { defaultValue: "Client ID" })} value={selectedClientId} />
            <DebugField label={t("settings.account.developer.fields.userId", { defaultValue: "User ID" })} value={profile.user_id} />
            <DebugField label={t("settings.account.developer.fields.deviceId", { defaultValue: "Device ID" })} value={profile.device_id} />
            <DebugField label={t("settings.account.developer.fields.displayName", { defaultValue: "Display name" })} value={profile.display_name} />
            <DebugField label={t("settings.account.developer.fields.avatarUrl", { defaultValue: "Avatar URL" })} value={profile.avatar_url} />
            <DebugField label={t("settings.account.developer.fields.status", { defaultValue: "Status" })} value={profile.profile_status} />
          </dl>

          <div className="space-y-2">
            <div className="text-sm font-medium text-foreground">
              {t("settings.account.developer.accountDebug.rawProfileJson", {
                defaultValue: "Raw profile JSON",
              })}
            </div>
            <pre className="overflow-x-auto py-3 text-xs text-muted-foreground">
              {JSON.stringify(profile, null, 2)}
            </pre>
          </div>
        </>
      ) : null}
    </SettingsCard>
  );
}

export function EmojiCacheDiagnosticsCard({
  cacheStats,
  cacheStatsLoading,
  cacheStatsEmptyLabel,
  onRefresh,
}: {
  cacheStats: EmojiCacheStats | null;
  cacheStatsLoading: boolean;
  cacheStatsEmptyLabel: string;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  return (
    <SettingsCard
      setting={settings.account.emojiCacheDiagnostics}
      description={t("settings.account.developer.emojiCache.description", {
        defaultValue: "Content-addressed local store for verified emoji blobs. Keyed by SHA-256 hash — not by MXC URL.",
      })}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <span className="min-w-0 break-words text-sm text-muted-foreground">
          {t("settings.account.developer.emojiCache.localCache", {
            defaultValue: "Local emoji cache",
          })}
        </span>
        <Button variant="outline" onClick={onRefresh} disabled={cacheStatsLoading}>
          <RefreshCw
            className={`h-4 w-4${cacheStatsLoading ? " animate-spin" : ""}`}
            aria-hidden="true"
          />
          {t("common.actions.refresh", { defaultValue: "Refresh" })}
        </Button>
      </div>

      {cacheStats ? (
        <dl className="grid gap-3 sm:grid-cols-2">
          <DebugField label={t("settings.account.developer.emojiCache.cachedBlobs", { defaultValue: "Cached blobs" })} value={String(cacheStats.cached_count)} />
          <DebugField label={t("settings.account.developer.emojiCache.totalSize", { defaultValue: "Total size" })} value={formatBytes(cacheStats.total_size_bytes)} />
        </dl>
      ) : (
        <div className="text-sm text-muted-foreground">
          {cacheStatsEmptyLabel}
        </div>
      )}
    </SettingsCard>
  );
}

function DebugField({ label, value }: { label: string; value: string | null | undefined }) {
  const { t } = useTranslation();

  return (
    <div className="py-3">
      <dt className="text-xs font-medium uppercase tracking-[0.18em] text-muted-foreground">{label}</dt>
      <dd className="mt-2 break-all text-sm text-foreground">
        {value || t("common.status.notSet", { defaultValue: "Not set" })}
      </dd>
    </div>
  );
}
