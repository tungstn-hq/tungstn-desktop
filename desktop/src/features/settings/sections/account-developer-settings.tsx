import { useEffect, useState } from "react";

import * as emojiBridge from "@/core/bridge/emoji";
import * as profileBridge from "@/core/bridge/profile";
import * as roomBridge from "@/core/bridge/rooms";
import type {
  EmojiCacheStats,
  RoomSummary,
  UserProfile,
} from "@/core/types";
import { PreferenceToggleRow } from "@/features/settings/components/preference-toggle-row";
import { SettingsCard } from "@/features/settings/components/settings-card";
import { settings } from "@/features/settings/model/settings-registry";
import { useToggleSetting } from "@/features/settings/model/use-toggle-setting";
import { useClientStore } from "@/stores/client-store";
import { useTranslation } from "react-i18next";
import {
  AccountDebugSettingsCard,
  EmojiCacheDiagnosticsCard,
} from "./account-developer-settings-panels";
import { SearchIndexDiagnosticsCard } from "./account-search-index-card";
import { useSearchIndexStatus } from "./use-search-index-status";
import { searchJobIsCancelable } from "./account-developer-settings-model";

export function AccountDeveloperSettingsSection() {
  const { t } = useTranslation();
  const developerMode = useToggleSetting(settings.account.developerMode);
  const selectedClientId = useClientStore((state) => state.activeClientId) ?? "";
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cacheStats, setCacheStats] = useState<EmojiCacheStats | null>(null);
  const [cacheStatsLoading, setCacheStatsLoading] = useState(false);
  const {
    status: searchStatus, loading: searchStatusLoading, error: searchStatusError,
    setError: setSearchStatusError, refresh: loadSearchStatus,
  } = useSearchIndexStatus(selectedClientId, developerMode.value);
  const [searchJobAction, setSearchJobAction] = useState<"rebuild" | "older" | "cancel" | null>(null);
  const [searchRooms, setSearchRooms] = useState<RoomSummary[]>([]);
  const searchJob = searchStatus?.rebuildJob ?? null;

  useEffect(() => {
    setSearchRooms([]);
    if (!developerMode.value || !selectedClientId) return;
    let cancelled = false;
    void roomBridge.getRooms(selectedClientId).then((rooms) => {
      if (!cancelled) setSearchRooms(rooms.filter((room) => room.is_encrypted && room.membership === "Joined" && room.room_type !== "Space"));
    }).catch((error) => {
      if (!cancelled) setSearchStatusError(error instanceof Error ? error.message : String(error));
    });
    return () => { cancelled = true; };
  }, [developerMode.value, selectedClientId, setSearchStatusError]);

  useEffect(() => {
    if (!developerMode.value || !selectedClientId) return;
    let cancelled = false;

    async function loadProfile() {
      setIsLoading(true);
      setError(null);
      try {
        const nextProfile = await profileBridge.getMyProfile(selectedClientId);
        if (!cancelled) {
          setProfile(nextProfile);
        }
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : String(e));
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    }

    void loadProfile();

    return () => {
      cancelled = true;
    };
  }, [developerMode.value, selectedClientId]);

  const loadCacheStats = () => {
    setCacheStatsLoading(true);
    void emojiBridge
      .getEmojiCacheStats()
      .then(setCacheStats)
      .finally(() => setCacheStatsLoading(false));
  };

  useEffect(() => {
    if (!developerMode.value) return;
    loadCacheStats();
  }, [developerMode.value]);

  const searchStatusEmptyLabel = searchStatusLoading
    ? t("common.status.loading", { defaultValue: "Loading…" })
    : t("settings.account.developer.searchIndex.noData", {
      defaultValue: "No search index status loaded",
    });
  const cacheStatsEmptyLabel = cacheStatsLoading
    ? t("common.status.loading", { defaultValue: "Loading…" })
    : t("settings.account.developer.emojiCache.noData", { defaultValue: "No data" });

  return (
    <div className="space-y-10">
      <SettingsCard
        setting={settings.account.developerMode}
        description={t("settings.account.developer.mode.description", {
          defaultValue: "Enable diagnostic views and raw debug details throughout the app.",
        })}
      >
        <PreferenceToggleRow
          setting={settings.account.developerMode}
          description={t("settings.account.developer.mode.toggle.description", {
            defaultValue: "Show session IDs, raw event data, and other debug details throughout the app.",
          })}
          checked={developerMode.value}
          disabled={developerMode.isLoading}
          onCheckedChange={(checked) => {
            void developerMode.setValue(checked);
          }}
        />
      </SettingsCard>

      {developerMode.value && (
        <>
          <AccountDebugSettingsCard
            isLoading={isLoading}
            error={error}
            profile={profile}
            selectedClientId={selectedClientId}
          />

          <SearchIndexDiagnosticsCard
            key={selectedClientId}
            selectedClientId={selectedClientId}
            searchStatus={searchStatus}
            searchStatusLoading={searchStatusLoading}
            searchStatusError={searchStatusError}
            searchStatusEmptyLabel={searchStatusEmptyLabel}
            searchJobAction={searchJobAction}
            rooms={searchRooms}
            onRefresh={() => { void loadSearchStatus(); }}
            onRebuild={() => { void handleRebuildSearchIndex(); }}
            onCancel={() => { void handleCancelSearchJob(); }}
            onIndexOlder={(roomId) => { void handleIndexOlder(roomId); }}
          />

          <EmojiCacheDiagnosticsCard
            cacheStats={cacheStats}
            cacheStatsLoading={cacheStatsLoading}
            cacheStatsEmptyLabel={cacheStatsEmptyLabel}
            onRefresh={loadCacheStats}
          />
        </>
      )}
    </div>
  );

  async function handleRebuildSearchIndex() {
    if (!selectedClientId) return;
    setSearchJobAction("rebuild");
    setSearchStatusError(null);
    try {
      await roomBridge.rebuildSearchIndex(selectedClientId);
      await loadSearchStatus({ silent: true });
    } catch (e) {
      setSearchStatusError(e instanceof Error ? e.message : String(e));
    } finally {
      setSearchJobAction(null);
    }
  }

  async function handleCancelSearchJob() {
    if (!selectedClientId || !searchJobIsCancelable(searchJob?.state) || !searchJob) return;
    setSearchJobAction("cancel");
    setSearchStatusError(null);
    try {
      await roomBridge.cancelSearchIndexJob(selectedClientId, searchJob.jobId);
      await loadSearchStatus({ silent: true });
    } catch (e) {
      setSearchStatusError(e instanceof Error ? e.message : String(e));
    } finally {
      setSearchJobAction(null);
    }
  }

  async function handleIndexOlder(roomId: string) {
    if (!selectedClientId || !searchRooms.some((room) => room.room_id === roomId)) return;
    setSearchJobAction("older");
    setSearchStatusError(null);
    try {
      await roomBridge.rebuildSearchIndex(selectedClientId, [roomId], true);
      await loadSearchStatus({ silent: true });
    } catch (error) {
      setSearchStatusError(error instanceof Error ? error.message : String(error));
    } finally {
      setSearchJobAction(null);
    }
  }
}
