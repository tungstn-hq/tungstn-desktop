import { useCallback, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import {
  Bookmark,
  BookmarkCheck,
  Loader2,
  Lock,
  Music2,
  Pencil,
  Play,
  Plus,
  Share2,
  Trash2,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SimpleTooltip } from "@/components/ui/tooltip";
import type {
  SoundboardItem,
  SoundboardPack,
  SubscribedSoundboardPackRef,
} from "@/core/types";
import { cn } from "@/lib/utils";
import { scopedEmoticonUrl } from "@/shared/media-thumbnail-cache-url";
import {
  soundboardAudioEngine,
  soundboardDecodedCacheKey,
} from "../audio/soundboard-audio-engine";
import { SOUNDBOARD_STATE_MAX_BYTES } from "../audio/waveform-trimmer";
import {
  soundboardMasterVolumeToScalar,
  useSoundboardAudioPreferenceStore,
} from "../state/soundboard-audio-preferences";
import {
  SoundboardUploadDialog,
  type SoundboardUploadSubmitPayload,
} from "./soundboard-upload-dialog";

export interface SoundboardPackManagerProps {
  clientId: string;
  roomId?: string | null;
  scope: "personal" | "room" | "space";
  isEncryptedRoom?: boolean;
  packs: readonly SoundboardPack[];
  inheritedPacks?: readonly SoundboardPack[];
  canEdit: boolean;
  loading?: boolean;
  subscribedRefs?: readonly SubscribedSoundboardPackRef[];
  onSubscribeToggle?: (pack: SoundboardPack, subscribed: boolean) => Promise<void>;
  onSharePack?: (pack: SoundboardPack) => void;
  onCreatePack: (displayName: string, attribution: string | null) => Promise<void>;
  onUpdatePack: (
    packKey: string,
    displayName: string,
    attribution: string | null,
  ) => Promise<void>;
  onDeletePack: (packKey: string) => Promise<void>;
  onAddSound: (
    packKey: string,
    payload: SoundboardUploadSubmitPayload,
  ) => Promise<void>;
  onUpdateSound: (
    packKey: string,
    payload: SoundboardUploadSubmitPayload,
  ) => Promise<void>;
  onDeleteSound: (packKey: string, shortcode: string) => Promise<void>;
}

interface UploadModalTarget {
  mode: "create" | "edit";
  pack: SoundboardPack;
  item: SoundboardItem | null;
}

function packRefKey(roomId: string, packKey: string): string {
  return `${roomId}::${packKey}`;
}

function formatKiB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function renderItemIcon(clientId: string, item: SoundboardItem): ReactNode {
  const imgSrc = scopedEmoticonUrl(clientId, item.emoji_url);
  if (imgSrc) {
    return (
      <img
        src={imgSrc}
        alt=""
        aria-hidden="true"
        className="size-4 shrink-0 object-contain"
      />
    );
  }
  if (item.emoji) {
    return (
      <span aria-hidden="true" className="shrink-0 text-sm leading-none">
        {item.emoji}
      </span>
    );
  }
  return <Music2 aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />;
}

export function SoundboardPackManager({
  clientId,
  roomId = null,
  scope,
  isEncryptedRoom = false,
  packs,
  inheritedPacks = [],
  canEdit,
  loading = false,
  subscribedRefs = [],
  onSubscribeToggle,
  onSharePack,
  onCreatePack,
  onUpdatePack,
  onDeletePack,
  onAddSound,
  onUpdateSound,
  onDeleteSound,
}: SoundboardPackManagerProps) {
  const { t } = useTranslation();
  const masterVolume = useSoundboardAudioPreferenceStore(
    (state) => state.masterVolume,
  );

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creatingPack, setCreatingPack] = useState(false);
  const [newPackName, setNewPackName] = useState("");
  const [newPackAttribution, setNewPackAttribution] = useState("");

  const [editingPackKey, setEditingPackKey] = useState<string | null>(null);
  const [editPackName, setEditPackName] = useState("");
  const [editPackAttribution, setEditPackAttribution] = useState("");

  const [uploadTarget, setUploadTarget] = useState<UploadModalTarget | null>(null);

  useEffect(() => () => soundboardAudioEngine.stopPreview(), []);

  const subscribedKeySet = useMemo(() => {
    const set = new Set<string>();
    for (const ref of subscribedRefs) {
      set.add(packRefKey(ref.room_id, ref.pack_key));
    }
    return set;
  }, [subscribedRefs]);

  const handlePreviewSound = useCallback(
    (pack: SoundboardPack, item: SoundboardItem) => {
      const scalar = soundboardMasterVolumeToScalar(masterVolume);
      const previewVolume = scalar > 0 ? scalar : 0.7;
      const effectiveRoomId = roomId ?? pack.room_id;
      void soundboardAudioEngine
        .previewSound({
          cacheKey: soundboardDecodedCacheKey(
            clientId,
            item.url,
            item.sha256,
            effectiveRoomId,
          ),
          source: {
            accountId: clientId,
            mxc: item.url,
            sha256: item.sha256,
            roomId: effectiveRoomId,
          },
          volume: item.volume,
          previewVolume,
        })
        .catch((previewErr) => {
          console.warn("[soundboard-pack-manager] Preview failed", {
            error: previewErr,
          });
          toast.error(
            previewErr instanceof Error ? previewErr.message : String(previewErr),
          );
        });
    },
    [clientId, masterVolume, roomId],
  );

  const handleCreatePack = async () => {
    const trimmedName = newPackName.trim();
    if (!trimmedName) return;
    setBusyKey("create-pack");
    setError(null);
    try {
      await onCreatePack(trimmedName, newPackAttribution.trim() || null);
      setCreatingPack(false);
      setNewPackName("");
      setNewPackAttribution("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleSavePackMeta = async (packKey: string) => {
    const trimmedName = editPackName.trim();
    if (!trimmedName) return;
    setBusyKey(`edit-pack:${packKey}`);
    setError(null);
    try {
      await onUpdatePack(packKey, trimmedName, editPackAttribution.trim() || null);
      setEditingPackKey(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeletePack = async (pack: SoundboardPack) => {
    setBusyKey(`delete-pack:${pack.pack_key}`);
    setError(null);
    try {
      await onDeletePack(pack.pack_key);
      toast.success(
        t("soundboard.packs.deletedToast", {
          defaultValue: "Deleted pack {{name}}",
          name: pack.display_name || pack.pack_key,
        }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeleteSound = async (pack: SoundboardPack, item: SoundboardItem) => {
    setBusyKey(`delete-sound:${pack.pack_key}:${item.shortcode}`);
    setError(null);
    try {
      await onDeleteSound(pack.pack_key, item.shortcode);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleSubscribeClick = async (pack: SoundboardPack, subscribed: boolean) => {
    if (!onSubscribeToggle) return;
    setBusyKey(`sub:${pack.room_id}:${pack.pack_key}`);
    setError(null);
    try {
      await onSubscribeToggle(pack, subscribed);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleUploadSubmit = async (payload: SoundboardUploadSubmitPayload) => {
    if (!uploadTarget) return;
    if (uploadTarget.mode === "edit") {
      await onUpdateSound(uploadTarget.pack.pack_key, payload);
    } else {
      await onAddSound(uploadTarget.pack.pack_key, payload);
    }
  };

  const renderPackCard = (pack: SoundboardPack, readOnlyOverride: boolean) => {
    const editable = !readOnlyOverride && pack.can_edit;
    const isEditing = editable && editingPackKey === pack.pack_key;
    const displayName =
      pack.display_name?.trim()
      || pack.pack_key
      || t("soundboard.packs.defaultName", { defaultValue: "Soundboard Pack" });
    const sizeRatio = Math.min(
      1,
      Math.max(0, pack.raw_content_bytes / SOUNDBOARD_STATE_MAX_BYTES),
    );
    const sizePercent = Math.round(sizeRatio * 100);

    let barColorClass = "bg-primary";
    if (sizePercent >= 95) {
      barColorClass = "bg-destructive";
    } else if (sizePercent >= 80) {
      barColorClass = "bg-amber-500";
    }

    const isSubscribed = subscribedKeySet.has(packRefKey(pack.room_id, pack.pack_key));
    const showSubscribe = scope !== "personal" && Boolean(onSubscribeToggle);
    const hasEncryptedSounds = pack.sounds.some((sound) => sound.has_encrypted_file);
    const subscribeBlockedByE2ee = hasEncryptedSounds && !isSubscribed;
    const showShare = scope === "personal" && Boolean(onSharePack);
    const shareDisabledReason =
      pack.sounds.length === 0
        ? t("soundboard.packs.shareEmptyTooltip", {
            defaultValue: "Add at least one sound before sharing this pack.",
          })
        : null;
    const shareButtonLabel = pack.shared_room_id
      ? t("soundboard.packs.sharedAction", { defaultValue: "Share" })
      : t("soundboard.packs.share", { defaultValue: "Share" });
    let shareAction: ReactNode = null;
    if (showShare && shareDisabledReason) {
      shareAction = (
        <SimpleTooltip content={shareDisabledReason}>
          <span tabIndex={0} className="inline-flex" title={shareDisabledReason}>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled
              title={shareDisabledReason}
            >
              <Share2 className="size-3.5" aria-hidden="true" />
              {t("soundboard.packs.share", { defaultValue: "Share" })}
            </Button>
          </span>
        </SimpleTooltip>
      );
    } else if (showShare) {
      shareAction = (
        <Button
          type="button"
          size="sm"
          variant={pack.shared_room_id ? "secondary" : "outline"}
          disabled={busyKey !== null}
          onClick={() => onSharePack?.(pack)}
        >
          <Share2 className="size-3.5" aria-hidden="true" />
          {shareButtonLabel}
        </Button>
      );
    }

    const encryptedSubscribeDisabledTooltip = t("soundboard.packs.encryptedSubscribeDisabled", {
      defaultValue:
        "Encrypted room packs are restricted to this room and cannot be subscribed to globally.",
    });
    const subscribeButtonLabel = isSubscribed
      ? t("soundboard.packs.subscribed", { defaultValue: "Subscribed" })
      : t("soundboard.packs.subscribe", { defaultValue: "Subscribe" });
    const subscribeButtonIcon = isSubscribed ? (
      <BookmarkCheck className="size-3.5" aria-hidden="true" />
    ) : (
      <Bookmark className="size-3.5" aria-hidden="true" />
    );
    let subscribeAction: ReactNode = null;
    if (showSubscribe && subscribeBlockedByE2ee) {
      subscribeAction = (
        <SimpleTooltip content={encryptedSubscribeDisabledTooltip}>
          <span
            tabIndex={0}
            className="inline-flex"
            title={encryptedSubscribeDisabledTooltip}
          >
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled
              title={encryptedSubscribeDisabledTooltip}
            >
              <Lock className="size-3.5" aria-hidden="true" />
              {t("soundboard.packs.subscribe", { defaultValue: "Subscribe" })}
            </Button>
          </span>
        </SimpleTooltip>
      );
    } else if (showSubscribe) {
      subscribeAction = (
        <Button
          type="button"
          size="sm"
          variant={isSubscribed ? "secondary" : "outline"}
          disabled={busyKey !== null}
          onClick={() => {
            void handleSubscribeClick(pack, !isSubscribed);
          }}
        >
          {subscribeButtonIcon}
          {subscribeButtonLabel}
        </Button>
      );
    }

    return (
      <div
        key={`${pack.room_id}:${pack.pack_key}`}
        className="space-y-3 rounded-xl border border-border/70 bg-card p-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          {isEditing && (
            <div className="flex flex-1 flex-wrap items-center gap-2">
              <Input
                value={editPackName}
                onChange={(event) => setEditPackName(event.currentTarget.value)}
                placeholder={t("soundboard.packs.namePlaceholder", {
                  defaultValue: "Pack name",
                })}
                className="h-8 max-w-xs"
                disabled={busyKey !== null}
              />
              <Input
                value={editPackAttribution}
                onChange={(event) =>
                  setEditPackAttribution(event.currentTarget.value)
                }
                placeholder={t("soundboard.packs.attributionPlaceholder", {
                  defaultValue: "Attribution (optional)",
                })}
                className="h-8 max-w-xs"
                disabled={busyKey !== null}
              />
              <Button
                type="button"
                size="sm"
                disabled={busyKey !== null || editPackName.trim().length === 0}
                onClick={() => {
                  void handleSavePackMeta(pack.pack_key);
                }}
              >
                {t("common.actions.save", { defaultValue: "Save" })}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busyKey !== null}
                onClick={() => setEditingPackKey(null)}
              >
                {t("common.actions.cancel", { defaultValue: "Cancel" })}
              </Button>
            </div>
          )}
          {!isEditing && (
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
              {pack.attribution && (
                <p className="text-xs text-muted-foreground">{pack.attribution}</p>
              )}
            </div>
          )}

          {!isEditing && (
            <div className="flex flex-wrap items-center gap-1.5">
              {shareAction}

              {subscribeAction}

              {editable && (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busyKey !== null}
                    onClick={() =>
                      setUploadTarget({ mode: "create", pack, item: null })
                    }
                  >
                    <Plus className="size-3.5" aria-hidden="true" />
                    {t("soundboard.packs.addSound", { defaultValue: "Add Sound" })}
                  </Button>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    disabled={busyKey !== null}
                    aria-label={t("soundboard.packs.editPackAria", {
                      defaultValue: "Edit pack {{name}}",
                      name: displayName,
                    })}
                    onClick={() => {
                      setEditingPackKey(pack.pack_key);
                      setEditPackName(pack.display_name ?? "");
                      setEditPackAttribution(pack.attribution ?? "");
                    }}
                  >
                    <Pencil className="size-3.5" aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="destructive-ghost"
                    disabled={busyKey !== null}
                    aria-label={t("soundboard.packs.deletePackAria", {
                      defaultValue: "Delete pack {{name}}",
                      name: displayName,
                    })}
                    onClick={() => {
                      void handleDeletePack(pack);
                    }}
                  >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                  </Button>
                </>
              )}
            </div>
          )}
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between text-[11px] text-muted-foreground">
            <span>
              {t("soundboard.packs.stateBudgetLabel", {
                defaultValue: "Pack state size",
              })}
            </span>
            <span className="tabular-nums">
              {formatKiB(pack.raw_content_bytes)} / 48.0 KiB ({sizePercent}%)
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className={cn("h-full transition-all", barColorClass)}
              style={{ width: `${sizePercent}%` }}
            />
          </div>
        </div>

        {pack.sounds.length === 0 && (
          <p className="rounded-lg border border-dashed border-border/60 px-3 py-4 text-center text-xs text-muted-foreground">
            {t("soundboard.packs.emptySounds", {
              defaultValue: "No sounds in this pack yet.",
            })}
          </p>
        )}
        {pack.sounds.length > 0 && (
          <div className="divide-y divide-border/60 overflow-hidden rounded-lg border border-border/60">
            {pack.sounds.map((item) => {
              const label = item.body?.trim() || item.shortcode;
              const volumePct = Math.round(
                Math.min(1, Math.max(0, item.volume)) * 100,
              );
              const durationLabel =
                typeof item.duration_ms === "number" && item.duration_ms > 0
                  ? `${(item.duration_ms / 1000).toFixed(1)}s`
                  : null;

              return (
                <div
                  key={item.shortcode}
                  className="flex flex-wrap items-center justify-between gap-2 bg-background/50 px-3 py-2"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    {renderItemIcon(clientId, item)}
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-foreground">
                          {label}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          :{item.shortcode}:
                        </span>
                        {item.has_encrypted_file ? (
                          <SimpleTooltip
                            content={t("soundboard.packs.encryptedItemTooltip", {
                              defaultValue: "Encrypted (room-only)",
                            })}
                          >
                            <Badge
                              variant="outline"
                              data-slot="soundboard-encrypted-badge"
                              className="inline-flex items-center gap-1 px-1.5 py-0 text-[10px] font-normal"
                            >
                              <Lock className="size-2.5" aria-hidden="true" />
                              {t("soundboard.packs.encryptedBadge", {
                                defaultValue: "Encrypted",
                              })}
                            </Badge>
                          </SimpleTooltip>
                        ) : null}
                      </div>
                      <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                        {durationLabel && <span>{durationLabel}</span>}
                        <span>
                          {t("soundboard.packs.volumeLabel", {
                            defaultValue: "Vol {{percent}}%",
                            percent: volumePct,
                          })}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={t("soundboard.packs.previewSoundAria", {
                        defaultValue: "Preview {{name}}",
                        name: label,
                      })}
                      onClick={() => handlePreviewSound(pack, item)}
                    >
                      <Play className="size-3.5" aria-hidden="true" />
                    </Button>
                    {editable && (
                      <>
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="ghost"
                          disabled={busyKey !== null}
                          aria-label={t("soundboard.packs.editSoundAria", {
                            defaultValue: "Edit {{name}}",
                            name: label,
                          })}
                          onClick={() =>
                            setUploadTarget({ mode: "edit", pack, item })
                          }
                        >
                          <Pencil className="size-3.5" aria-hidden="true" />
                        </Button>
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="destructive-ghost"
                          disabled={busyKey !== null}
                          aria-label={t("soundboard.packs.deleteSoundAria", {
                            defaultValue: "Delete {{name}}",
                            name: label,
                          })}
                          onClick={() => {
                            void handleDeleteSound(pack, item);
                          }}
                        >
                          <Trash2 className="size-3.5" aria-hidden="true" />
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {error ? (
        <div
          role="alert"
          className="break-words rounded-lg bg-destructive/10 px-4 py-3 text-sm text-destructive"
        >
          {error}
        </div>
      ) : null}

      {canEdit && !creatingPack ? (
        <Button
          type="button"
          disabled={busyKey !== null}
          onClick={() => setCreatingPack(true)}
        >
          <Plus className="size-4" aria-hidden="true" />
          {t("soundboard.packs.newPack", { defaultValue: "New Soundboard Pack" })}
        </Button>
      ) : null}

      {canEdit && creatingPack && (
        <div className="space-y-3 rounded-xl border border-border/70 bg-muted/20 p-4">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Input
              value={newPackName}
              onChange={(event) => setNewPackName(event.currentTarget.value)}
              placeholder={t("soundboard.packs.namePlaceholder", {
                defaultValue: "Pack name",
              })}
              disabled={busyKey !== null}
            />
            <Input
              value={newPackAttribution}
              onChange={(event) =>
                setNewPackAttribution(event.currentTarget.value)
              }
              placeholder={t("soundboard.packs.attributionPlaceholder", {
                defaultValue: "Attribution (optional)",
              })}
              disabled={busyKey !== null}
            />
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              disabled={busyKey !== null || newPackName.trim().length === 0}
              onClick={() => {
                void handleCreatePack();
              }}
            >
              {busyKey === "create-pack" && (
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              )}
              {t("common.actions.create", { defaultValue: "Create" })}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busyKey !== null}
              onClick={() => {
                setCreatingPack(false);
                setNewPackName("");
                setNewPackAttribution("");
              }}
            >
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </Button>
          </div>
        </div>
      )}

      {loading && packs.length === 0 ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          {t("soundboard.packs.loading", {
            defaultValue: "Loading soundboard packs…",
          })}
        </p>
      ) : null}

      {!loading && packs.length === 0 ? (
        <div className="rounded-xl border border-border/70 bg-card px-5 py-4 text-sm text-muted-foreground">
          {t("soundboard.packs.empty", {
            defaultValue: "No soundboard packs yet.",
          })}
        </div>
      ) : null}

      {packs.length > 0 ? (
        <div className="space-y-4">
          {packs.map((pack) => renderPackCard(pack, false))}
        </div>
      ) : null}

      {inheritedPacks.length > 0 ? (
        <div className="space-y-3 pt-2">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {t("soundboard.packs.inheritedSpaceHeading", {
              defaultValue: "Inherited from Parent Spaces",
            })}
          </h4>
          <div className="space-y-4">
            {inheritedPacks.map((pack) => renderPackCard(pack, true))}
          </div>
        </div>
      ) : null}

      <SoundboardUploadDialog
        open={uploadTarget !== null}
        onOpenChange={(open) => {
          if (!open) setUploadTarget(null);
        }}
        mode={uploadTarget?.mode ?? "create"}
        scope={scope}
        isEncryptedRoom={isEncryptedRoom}
        clientId={clientId}
        roomId={roomId}
        packName={uploadTarget?.pack.display_name || uploadTarget?.pack.pack_key}
        existingShortcodes={
          uploadTarget?.pack.sounds.map((sound) => sound.shortcode) ?? []
        }
        initialItem={uploadTarget?.item ?? null}
        onSubmit={handleUploadSubmit}
      />
    </div>
  );
}
