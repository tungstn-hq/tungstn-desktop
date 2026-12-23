import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { eagerlyEmojiCache, runEmojiRepairWorker } from "@/core/bridge/emoji";
import type { AccountEmoticonState, EmojiRepairRunResult } from "@/core/types";
import { PreferenceToggleRow } from "@/features/settings/components/preference-toggle-row";
import { SettingsCard } from "@/features/settings/components/settings-card";
import { settings } from "@/features/settings/model/settings-registry";
import { useToggleSetting } from "@/features/settings/model/use-toggle-setting";

interface EmojiDownloadSettingsProps {
  clientId: string;
  favoritePacks?: AccountEmoticonState["global_packs"];
}

export function EmojiDownloadSettings({ clientId, favoritePacks }: EmojiDownloadSettingsProps) {
  const { t } = useTranslation();
  const setting = settings.account.eagerEmojiCaching;
  const preference = useToggleSetting(setting, { activeClientId: clientId || null });
  const [savingRoomId, setSavingRoomId] = useState<string | null>(null);
  const [result, setResult] = useState<{ roomName: string; count: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const rooms = new Map<string, string>();
  for (const { room_id, room_name } of favoritePacks ?? []) {
    const name = room_name?.trim();
    if (name || !rooms.has(room_id)) rooms.set(room_id, name || room_id);
  }

  async function saveRoom(roomId: string, roomName: string) {
    setSavingRoomId(roomId);
    setResult(null);
    setError(null);
    try {
      const count = await eagerlyEmojiCache(clientId, roomId);
      setResult({ roomName, count });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingRoomId(null);
    }
  }

  async function showOptions(checked: boolean) {
    setError(null);
    setResult(null);
    try {
      await preference.setValue(checked);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <SettingsCard
      setting={settings.account.emojiCaching}
      description={t("settings.account.emoticons.caching.description", {
        defaultValue: "Keep a local copy of room emoji in case the original images disappear. Downloads include emoji that Tungstn can verify.",
      })}
    >
      <PreferenceToggleRow
        id="emoji-download-options"
        setting={setting}
        description={t("settings.account.emoticons.caching.eager.description", {
          defaultValue: "Show per-room buttons to download verified emoji from your favorite packs.",
        })}
        checked={preference.value}
        disabled={!preference.isAvailable || preference.isLoading}
        onCheckedChange={(checked) => void showOptions(checked)}
      />
      {preference.value && clientId && (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">
            {t("settings.account.emoticons.caching.manualDescription", {
              defaultValue: "Choose a room below to save emoji from its packs. Rooms appear here when you favorite one of their packs.",
            })}
          </p>
          <div className="flex flex-wrap gap-2">
            {Array.from(rooms, ([roomId, roomName]) => (
              <Button
                key={roomId}
                variant="outline"
                size="sm"
                className="h-auto min-h-8 max-w-full whitespace-normal [overflow-wrap:anywhere]"
                disabled={savingRoomId !== null}
                onClick={() => void saveRoom(roomId, roomName)}
              >
                {savingRoomId === roomId
                  ? t("settings.account.emoticons.caching.saving", { defaultValue: "Saving…" })
                  : t("settings.account.emoticons.caching.saveRoom", {
                      defaultValue: "Save emoji from {{roomName}}",
                      roomName,
                    })}
              </Button>
            ))}
            {favoritePacks?.length === 0 && (
              <p className="text-xs text-muted-foreground">
                {t("settings.account.emoticons.caching.noFavoritePacks", {
                  defaultValue: "Add a room or space pack to your favorites to see download options here.",
                })}
              </p>
            )}
          </div>
          <p role="status" className="break-words text-xs text-muted-foreground empty:hidden">
            {result && t("settings.account.emoticons.caching.savedFiles", {
              defaultValue_one: "Saved {{count}} new file from {{roomName}}.",
              defaultValue: "Saved {{count}} new files from {{roomName}}.",
              count: result.count,
              roomName: result.roomName,
            })}
          </p>
        </div>
      )}
      {error && (
        <div role="alert" className="break-words rounded-lg bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {error}
        </div>
      )}
    </SettingsCard>
  );
}

export function EmojiRepairSettings({ clientId }: { clientId: string }) {
  const { t } = useTranslation();
  const setting = settings.account.participateInEmojiRepair;
  const preference = useToggleSetting(setting, { activeClientId: clientId || null });
  const [changingPreference, setChangingPreference] = useState(false);
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<EmojiRepairRunResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function checkForRepairs() {
    setChecking(true);
    setResult(null);
    setError(null);
    try {
      setResult(await runEmojiRepairWorker(clientId));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setChecking(false);
    }
  }

  async function changeParticipation(checked: boolean) {
    setChangingPreference(true);
    setError(null);
    try {
      await preference.setValue(checked);
      if (checked) await checkForRepairs();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setChangingPreference(false);
    }
  }

  return (
    <SettingsCard
      setting={settings.account.emojiRepair}
      description={t("settings.account.emoticons.repair.description", {
        defaultValue: "You can check once or turn on automatic checks for this account.",
      })}
    >
      <PreferenceToggleRow
        id="emoji-repair-participation"
        setting={setting}
        description={t("settings.account.emoticons.repair.participate.description", {
          defaultValue: "When a room requests a repair and you have permission, Tungstn can upload a verified copy from this device.",
        })}
        checked={preference.value}
        disabled={!preference.isAvailable || preference.isLoading || changingPreference || checking}
        onCheckedChange={(checked) => void changeParticipation(checked)}
      />
      <div className="flex flex-wrap items-center gap-3">
        <Button
          variant="outline"
          disabled={!clientId || changingPreference || checking}
          onClick={() => void checkForRepairs()}
        >
          {checking
            ? t("common.status.running", { defaultValue: "Running…" })
            : t("settings.account.emoticons.repair.runWorker", { defaultValue: "Check for emoji repairs" })}
        </Button>
        <span role="status" className="min-w-0 break-words text-xs text-muted-foreground">
          {result
            ? t("settings.account.emoticons.repair.summary", {
                defaultValue: "Published {{published}}, claimed {{claimed}}, skipped {{skipped}}, failed {{failed}}.",
                published: result.published_count,
                claimed: result.claimed_count,
                skipped: result.skipped_count,
                failed: result.failed_count,
              })
            : t("settings.account.emoticons.repair.roomAuthorityHint", {
                defaultValue: "You can see your repair permissions in the room’s emoji settings.",
              })}
        </span>
      </div>
      {error && (
        <div role="alert" className="break-words rounded-lg bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {error}
        </div>
      )}
    </SettingsCard>
  );
}
