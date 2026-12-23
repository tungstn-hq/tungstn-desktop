import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { AlertTriangle, Loader2, Lock, Music2, Play } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { SimpleTooltip } from "@/components/ui/tooltip";
import type {
  SoundboardEntranceRef,
  SoundboardItem,
  SoundboardPack,
} from "@/core/types";
import { SettingsCard } from "@/features/settings/components/settings-card";
import { settings } from "@/features/settings/model/settings-registry";
import {
  SoundboardEntrancePicker,
  SoundboardPackManager,
  SoundboardSharePackDialog,
  collectEligibleEntranceOptions,
  soundboardAudioEngine,
  soundboardDecodedCacheKey,
  soundboardMasterVolumeToScalar,
  useSoundboardAudioPreferenceStore,
  useSoundboardStore,
  type SoundboardUploadSubmitPayload,
} from "@/features/soundboard";
import { scopedEmoticonUrl } from "@/shared/media-thumbnail-cache-url";
import { useClientStore } from "@/stores/client-store";

export function AccountSoundboardSettingsSection() {
  const selectedClientId = useClientStore((state) => state.activeClientId) ?? "";
  return (
    <AccountSoundboardSettings
      key={selectedClientId}
      selectedClientId={selectedClientId}
    />
  );
}

export function AccountSoundboardSettings({
  selectedClientId,
}: {
  selectedClientId: string;
}) {
  const { t } = useTranslation();
  const accountState = useSoundboardStore(
    (state) => state.accountStateByClient[selectedClientId],
  );
  const loading = useSoundboardStore(
    (state) => state.loadingAccountByClient[selectedClientId] === true,
  );
  const loadAccountSoundboardState = useSoundboardStore(
    (state) => state.loadAccountSoundboardState,
  );
  const createPersonalPack = useSoundboardStore(
    (state) => state.createPersonalPack,
  );
  const updatePersonalPack = useSoundboardStore(
    (state) => state.updatePersonalPack,
  );
  const deletePersonalPack = useSoundboardStore(
    (state) => state.deletePersonalPack,
  );
  const addPersonalSound = useSoundboardStore((state) => state.addPersonalSound);
  const updatePersonalSound = useSoundboardStore(
    (state) => state.updatePersonalSound,
  );
  const deletePersonalSound = useSoundboardStore(
    (state) => state.deletePersonalSound,
  );
  const unsubscribePack = useSoundboardStore((state) => state.unsubscribePack);
  const recreatePersonalVault = useSoundboardStore(
    (state) => state.recreatePersonalVault,
  );
  const sharePersonalPack = useSoundboardStore(
    (state) => state.sharePersonalPack,
  );
  const setPreferences = useSoundboardStore((state) => state.setPreferences);
  const masterVolume = useSoundboardAudioPreferenceStore(
    (state) => state.masterVolume,
  );
  const legacyCompatFallbackEnabled = useSoundboardAudioPreferenceStore(
    (state) => state.legacyCompatFallbackEnabled,
  );
  const setLegacyCompatFallbackEnabled = useSoundboardAudioPreferenceStore(
    (state) => state.setLegacyCompatFallbackEnabled,
  );

  const legacyCompatSwitchId = useId();
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [savingEntrance, setSavingEntrance] = useState(false);
  const [unsubscribingKey, setUnsubscribingKey] = useState<string | null>(null);
  const [sharePackKey, setSharePackKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedClientId) return;
    void loadAccountSoundboardState(selectedClientId).catch((err) => {
      setError(err instanceof Error ? err.message : String(err));
    });
  }, [loadAccountSoundboardState, selectedClientId]);

  useEffect(() => () => soundboardAudioEngine.stopPreview(), []);

  const handleRecreateVault = async (purgeMissingRefs: boolean) => {
    if (!selectedClientId) return;
    setRecoveryBusy(true);
    setError(null);
    try {
      await recreatePersonalVault(selectedClientId, purgeMissingRefs);
      toast.success(
        purgeMissingRefs
          ? t("settings.account.soundboard.vaultRecoveredPruned", {
              defaultValue: "Created a fresh personal vault and pruned dead references.",
            })
          : t("settings.account.soundboard.vaultRecoveredKept", {
              defaultValue: "Created a fresh personal soundboard vault.",
            }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRecoveryBusy(false);
    }
  };

  const handlePreviewSubscribedItem = useCallback(
    (pack: SoundboardPack, item: SoundboardItem) => {
      if (item.has_encrypted_file) {
        return;
      }
      const scalar = soundboardMasterVolumeToScalar(masterVolume);
      const previewVolume = scalar > 0 ? scalar : 0.7;
      void soundboardAudioEngine
        .previewSound({
          cacheKey: soundboardDecodedCacheKey(
            selectedClientId,
            item.url,
            item.sha256,
            pack.room_id,
          ),
          source: {
            accountId: selectedClientId,
            mxc: item.url,
            sha256: item.sha256,
            roomId: pack.room_id,
          },
          volume: item.volume,
          previewVolume,
        })
        .catch((previewErr) => {
          console.warn("[account-soundboard-settings] Preview failed", {
            error: previewErr,
          });
          toast.error(
            previewErr instanceof Error ? previewErr.message : String(previewErr),
          );
        });
    },
    [masterVolume, selectedClientId],
  );

  const handleUnsubscribe = async (roomId: string, packKey: string) => {
    if (!selectedClientId) return;
    const key = `${roomId}:${packKey}`;
    setUnsubscribingKey(key);
    setError(null);
    try {
      await unsubscribePack(selectedClientId, roomId, packKey);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUnsubscribingKey(null);
    }
  };

  const handleDefaultEntranceChange = useCallback(
    async (nextRef: SoundboardEntranceRef | null) => {
      if (!selectedClientId || !accountState) return;
      const currentPrefs = accountState.preferences;
      setSavingEntrance(true);
      setError(null);
      try {
        await setPreferences(selectedClientId, {
          ...currentPrefs,
          default_entrance: nextRef,
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSavingEntrance(false);
      }
    },
    [accountState, selectedClientId, setPreferences],
  );

  const entranceOptions = useMemo(
    () =>
      collectEligibleEntranceOptions({
        roomId: null,
        personalPacks: accountState?.personal_packs,
        subscribedPacks: accountState?.subscribed_packs,
        builtinPacks: accountState?.builtin_packs,
      }),
    [
      accountState?.builtin_packs,
      accountState?.personal_packs,
      accountState?.subscribed_packs,
    ],
  );

  const showVaultRecovery = accountState?.vault_status === "left_or_missing";
  const subscribedPacks = accountState?.subscribed_packs ?? [];
  const builtinPacks = accountState?.builtin_packs ?? [];
  const sharePackTarget =
    sharePackKey !== null
      ? (accountState?.personal_packs.find(
          (pack) => pack.pack_key === sharePackKey,
        ) ?? null)
      : null;

  return (
    <div className="space-y-10">
      {showVaultRecovery && (
        <div
          role="alert"
          data-slot="soundboard-vault-recovery-banner"
          className="space-y-3 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle
              className="mt-0.5 size-5 shrink-0 text-amber-500"
              aria-hidden="true"
            />
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-foreground">
                {t("settings.account.soundboard.vaultMissingTitle", {
                  defaultValue: "Personal soundboard vault unavailable",
                })}
              </h3>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("settings.account.soundboard.vaultMissingDescription", {
                  defaultValue:
                    "Your personal soundboard vault room was left or can no longer be accessed (for example from another Matrix client). Existing references have not been removed. You can create a fresh vault while keeping old references or prune dead vault entries.",
                })}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 pl-7">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={recoveryBusy}
              onClick={() => {
                void handleRecreateVault(false);
              }}
            >
              {recoveryBusy && (
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              )}
              {t("settings.account.soundboard.recreateKeepRefs", {
                defaultValue: "Create Fresh Vault",
              })}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={recoveryBusy}
              onClick={() => {
                void handleRecreateVault(true);
              }}
            >
              {t("settings.account.soundboard.recreatePurgeRefs", {
                defaultValue: "Create Fresh Vault & Prune Missing Refs",
              })}
            </Button>
          </div>
        </div>
      )}

      {error ? (
        <div
          role="alert"
          className="break-words rounded-lg bg-destructive/10 px-4 py-3 text-sm text-destructive"
        >
          {error}
        </div>
      ) : null}

      <SettingsCard
        setting={settings.account.personalSoundboardPacks}
        description={t("settings.account.soundboard.personalPacks.description", {
          defaultValue:
            "Create and organize personal soundboard packs synced in your private Matrix vault room.",
        })}
      >
        <SoundboardPackManager
          clientId={selectedClientId}
          scope="personal"
          packs={accountState?.personal_packs ?? []}
          canEdit={Boolean(selectedClientId)}
          loading={loading}
          onSharePack={(pack) => setSharePackKey(pack.pack_key)}
          onCreatePack={async (displayName, attribution) => {
            await createPersonalPack(
              selectedClientId,
              displayName,
              null,
              null,
              attribution,
            );
          }}
          onUpdatePack={async (packKey, displayName, attribution) => {
            await updatePersonalPack(
              selectedClientId,
              packKey,
              displayName,
              null,
              null,
              attribution,
            );
          }}
          onDeletePack={async (packKey) => {
            await deletePersonalPack(selectedClientId, packKey);
          }}
          onAddSound={async (packKey, payload: SoundboardUploadSubmitPayload) => {
            if (!payload.audioBytes) return;
            await addPersonalSound(
              selectedClientId,
              packKey,
              payload.shortcode,
              payload.body,
              payload.audioBytes,
              payload.emoji,
              payload.emojiUrl,
              payload.volume,
              payload.durationMs,
            );
          }}
          onUpdateSound={async (
            packKey,
            payload: SoundboardUploadSubmitPayload,
          ) => {
            await updatePersonalSound(
              selectedClientId,
              packKey,
              payload.shortcode,
              payload.body,
              payload.audioBytes,
              payload.emoji,
              payload.clearEmoji,
              payload.emojiUrl,
              payload.clearEmojiUrl,
              payload.volume,
              payload.durationMs,
            );
          }}
          onDeleteSound={async (packKey, shortcode) => {
            await deletePersonalSound(selectedClientId, packKey, shortcode);
          }}
        />
      </SettingsCard>

      <SettingsCard
        setting={settings.account.soundboardEntrance}
        description={t("settings.account.soundboard.entrance.description", {
          defaultValue:
            "Automatically play a short clip when you join a voice call. Room settings can override this default, and entrance sounds are skipped during reconnects or calls with more than 12 participants.",
        })}
      >
        <SoundboardEntrancePicker
          clientId={selectedClientId}
          roomId={null}
          value={accountState?.preferences.default_entrance ?? null}
          options={entranceOptions}
          emptyOptionLabel={t("settings.account.soundboard.entrance.none", {
            defaultValue: "None",
          })}
          disabled={!selectedClientId || loading || !accountState}
          saving={savingEntrance}
          dataSlot="account-soundboard-entrance-picker"
          ariaLabel={t("settings.account.soundboard.entrance.pickerAria", {
            defaultValue: "Default entrance sound",
          })}
          onChange={handleDefaultEntranceChange}
        />
      </SettingsCard>

      <SettingsCard
        setting={settings.account.soundboardLegacyCompat}
        description={t("settings.account.soundboard.legacyCompat.description", {
          defaultValue:
            "Stream soundboard clips over a separate call audio track when non-MSC4577 peers (such as legacy Element Call clients) are in the room. Tungstn and other MSC4577 peers ignore the fallback track to prevent double playback. Stored locally on this device.",
        })}
      >
        <div
          data-slot="account-soundboard-legacy-compat"
          className="flex items-center justify-between gap-4 rounded-xl border border-border/70 bg-card p-4"
        >
          <div className="space-y-1">
            <Label htmlFor={legacyCompatSwitchId}>
              {t("settings.account.soundboard.legacyCompat.toggleLabel", {
                defaultValue: "Enable audio fallback for legacy clients",
              })}
            </Label>
            <p className="text-xs text-muted-foreground">
              {t("settings.account.soundboard.legacyCompat.toggleHint", {
                defaultValue:
                  "Inactive unless another participant in the call does not support MSC4577 soundboard playback.",
              })}
            </p>
          </div>
          <Switch
            id={legacyCompatSwitchId}
            data-slot="account-soundboard-legacy-compat-switch"
            checked={legacyCompatFallbackEnabled}
            onCheckedChange={setLegacyCompatFallbackEnabled}
          />
        </div>
      </SettingsCard>

      <SettingsCard
        setting={settings.account.subscribedSoundboardPacks}
        description={t(
          "settings.account.soundboard.subscribedPacks.description",
          {
            defaultValue:
              "Room and Space soundboard packs you subscribed to for use across calls.",
          },
        )}
      >
        {subscribedPacks.length === 0 && (
          <div className="flex items-center gap-2.5 rounded-xl border border-border/70 bg-card px-5 py-4 text-sm text-muted-foreground">
            <Music2 className="size-4 shrink-0 opacity-70" aria-hidden="true" />
            <span>
              {t("settings.account.soundboard.subscribedPacks.empty", {
                defaultValue:
                  "You have not subscribed to any room or space soundboard packs yet.",
              })}
            </span>
          </div>
        )}
        {subscribedPacks.length > 0 && (
          <div className="space-y-3">
            {subscribedPacks.map((pack) => {
              const key = `${pack.room_id}:${pack.pack_key}`;
              const displayName = pack.display_name?.trim() || pack.pack_key;
              return (
                <div
                  key={key}
                  className="space-y-3 rounded-xl border border-border/70 bg-card p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-semibold text-foreground">
                          {displayName}
                        </span>
                        <Badge variant="secondary" className="text-xs font-normal">
                          {t("soundboard.packs.soundCount", {
                            defaultValue_one: "{{count}} sound",
                            defaultValue: "{{count}} sounds",
                            count: pack.sounds.length,
                          })}
                        </Badge>
                      </div>
                      <p className="break-all text-xs text-muted-foreground">
                        {pack.room_id}
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={unsubscribingKey !== null}
                      onClick={() => {
                        void handleUnsubscribe(pack.room_id, pack.pack_key);
                      }}
                    >
                      {t("soundboard.packs.unsubscribe", {
                        defaultValue: "Unsubscribe",
                      })}
                    </Button>
                  </div>

                  {pack.sounds.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {pack.sounds.map((item) => {
                        const label = item.body?.trim() || item.shortcode;
                        const emojiImgSrc = scopedEmoticonUrl(selectedClientId, item.emoji_url);
                        if (item.has_encrypted_file) {
                          const encryptedReason = t(
                            "settings.account.soundboard.subscribedPacks.encryptedRoomOnlyTooltip",
                            {
                              defaultValue:
                                "Encrypted clip is restricted to its room and cannot be previewed from subscribed packs.",
                            },
                          );
                          return (
                            <SimpleTooltip key={item.shortcode} content={encryptedReason}>
                              <span
                                tabIndex={0}
                                className="inline-flex"
                                title={encryptedReason}
                              >
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="secondary"
                                  disabled
                                  data-slot="soundboard-encrypted-badge"
                                  title={encryptedReason}
                                >
                                  <Lock className="size-3" aria-hidden="true" />
                                  {emojiImgSrc && (
                                    <img
                                      src={emojiImgSrc}
                                      alt=""
                                      aria-hidden="true"
                                      className="size-3.5 shrink-0 object-contain"
                                    />
                                  )}
                                  {!emojiImgSrc && item.emoji && (
                                    <span aria-hidden="true">{item.emoji}</span>
                                  )}
                                  <span className="max-w-32 truncate">{label}</span>
                                </Button>
                              </span>
                            </SimpleTooltip>
                          );
                        }
                        return (
                          <Button
                            key={item.shortcode}
                            type="button"
                            size="xs"
                            variant="secondary"
                            onClick={() => handlePreviewSubscribedItem(pack, item)}
                          >
                            <Play className="size-3" aria-hidden="true" />
                            {emojiImgSrc && (
                              <img
                                src={emojiImgSrc}
                                alt=""
                                aria-hidden="true"
                                className="size-3.5 shrink-0 object-contain"
                              />
                            )}
                            {!emojiImgSrc && item.emoji && (
                              <span aria-hidden="true">{item.emoji}</span>
                            )}
                            <span className="max-w-32 truncate">{label}</span>
                          </Button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </SettingsCard>

      {builtinPacks.length > 0 && (
        <SettingsCard
          setting={settings.account.defaultSoundboardPacks}
          description={t("settings.account.soundboard.defaultPacks.description", {
            defaultValue:
              "Built-in soundboard packs available across your voice calls.",
          })}
        >
          <div
            data-slot="account-soundboard-default-packs"
            className="space-y-3"
          >
            {builtinPacks.map((pack) => {
              const key = `${pack.room_id}:${pack.pack_key}`;
              const displayName = pack.display_name?.trim() || pack.pack_key;
              return (
                <div
                  key={key}
                  className="space-y-3 rounded-xl border border-border/70 bg-card p-4"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-semibold text-foreground">
                        {displayName}
                      </span>
                      <Badge variant="outline" className="text-xs font-normal">
                        {t("soundboard.packs.builtinBadge", {
                          defaultValue: "Built-in",
                        })}
                      </Badge>
                      <Badge variant="secondary" className="text-xs font-normal">
                        {t("soundboard.packs.soundCount", {
                          defaultValue_one: "{{count}} sound",
                          defaultValue: "{{count}} sounds",
                          count: pack.sounds.length,
                        })}
                      </Badge>
                    </div>
                    {pack.attribution && (
                      <p className="text-xs text-muted-foreground">
                        {pack.attribution}
                      </p>
                    )}
                  </div>

                  {pack.sounds.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {pack.sounds.map((item) => {
                        const label = item.body?.trim() || item.shortcode;
                        return (
                          <Button
                            key={item.shortcode}
                            type="button"
                            size="xs"
                            variant="secondary"
                            onClick={() => handlePreviewSubscribedItem(pack, item)}
                          >
                            <Play className="size-3" aria-hidden="true" />
                            {item.emoji && (
                              <span aria-hidden="true">{item.emoji}</span>
                            )}
                            <span className="max-w-36 truncate">{label}</span>
                          </Button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </SettingsCard>
      )}

      <SoundboardSharePackDialog
        open={sharePackTarget !== null}
        onOpenChange={(open) => {
          if (!open) setSharePackKey(null);
        }}
        pack={sharePackTarget}
        onShare={async (packKey, inviteUserIds) =>
          sharePersonalPack(selectedClientId, packKey, inviteUserIds)
        }
      />
    </div>
  );
}
