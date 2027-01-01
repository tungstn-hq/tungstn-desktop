import { Star } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import * as roomBridge from "@/core/bridge/rooms";
import type {
  EmoticonPack,
  TungstnEmojiRepairRequest,
} from "@/core/types";
import type { EmoticonTargetRoom } from "./room-emoticons-settings-state";
import { cn } from "@/lib/utils";
import { EmoticonPackCard } from "@/shared/emoticon-pack-card";
import { notifyEmoticonPacksChanged } from "@/shared/emoticons";
import { scopedMediaUrl } from "@/shared/media-thumbnail-cache-url";
import { RoomEmoticonCard } from "./room-emoticon-card";

interface PackCardProps {
  room: EmoticonTargetRoom;
  pack: EmoticonPack;
  editable: boolean;
  canRepair: boolean;
  isFavorited: boolean;
  repairRequestByEmojiId: ReadonlyMap<string, TungstnEmojiRepairRequest>;
  orphanedEmojiIds: ReadonlySet<string>;
  busyKey: string | null;
  setBusyKey: (value: string | null) => void;
  onChanged: () => Promise<void>;
  onError: (value: string | null) => void;
  onToggleFavorite: (packStateKey: string) => Promise<void>;
  onRequestRepair: (emojiId: string) => Promise<void>;
  onClearRepairRequest: (emojiId: string) => Promise<void>;
}

export function PackCard({
  room,
  pack,
  editable,
  canRepair,
  isFavorited,
  repairRequestByEmojiId,
  orphanedEmojiIds,
  busyKey,
  setBusyKey,
  onChanged,
  onError,
  onToggleFavorite,
  onRequestRepair,
  onClearRepairRequest,
}: PackCardProps) {
  const { t } = useTranslation();

  const anyBusy = busyKey !== null;
  const isTogglingFavorite = busyKey === `favorite-pack:${pack.state_key}`;
  const isMigratingPack = busyKey === `migrate-pack:${pack.state_key}`;
  const legacyEventType = editable && pack.event_type && pack.event_type !== "m.room.image_pack"
    ? pack.event_type
    : null;
  const upgradeLabel = isMigratingPack
    ? t("roomEmoticons.actions.upgradingPack", { defaultValue: "Upgrading…" })
    : t("roomEmoticons.actions.upgradePack", { defaultValue: "Upgrade" });
  const packAvatarSrc = pack.avatar_url ? scopedMediaUrl(room.client_id, pack.avatar_url) : null;
  let favoriteLabel: string = t("roomEmoticons.actions.favorite", { defaultValue: "Favorite" });
  if (isTogglingFavorite) {
    favoriteLabel = t("common.status.savingEllipsis", { defaultValue: "Saving..." });
  } else if (isFavorited) {
    favoriteLabel = t("roomEmoticons.actions.favorited", { defaultValue: "Favorited" });
  }

  const handleMigratePack = async () => {
    setBusyKey(`migrate-pack:${pack.state_key}`);
    onError(null);
    try {
      await roomBridge.migrateRoomEmoticonPack(room.client_id, room.room_id, pack.state_key);
      notifyEmoticonPacksChanged();
      await onChanged();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <EmoticonPackCard
      pack={pack}
      avatarSrc={packAvatarSrc}
      editable={editable}
      busyKey={busyKey}
      setBusyKey={setBusyKey}
      onChanged={onChanged}
      onError={onError}
      addEmojiLabel={t("roomEmoticons.actions.addEmoji", { defaultValue: "Add Emoji" })}
      editPackLabel={t("roomEmoticons.actions.editPack", { defaultValue: "Edit Pack" })}
      savePackLabel={t("roomEmoticons.actions.savePack", { defaultValue: "Save Pack" })}
      headerNotice={legacyEventType ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/25 bg-warning/8 px-3 py-2 text-xs">
          <span className="min-w-0 text-muted-foreground">
            {t("roomEmoticons.legacyPack.notice", {
              defaultValue: "Legacy pack format ({{eventType}}) — Upgrade to Matrix v1.19",
              eventType: legacyEventType,
            })}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={anyBusy}
            onClick={() => { void handleMigratePack(); }}
          >
            {upgradeLabel}
          </Button>
        </div>
      ) : undefined}
      extraHeaderActions={(
        <Button
          type="button"
          variant={isFavorited ? "secondary" : "outline"}
          size="sm"
          disabled={anyBusy}
          aria-pressed={isFavorited}
          onClick={() => { void onToggleFavorite(pack.state_key); }}
        >
          <Star
            className={cn(
              "h-3.5 w-3.5",
              isFavorited && "fill-current text-warning",
            )}
          />
          {favoriteLabel}
        </Button>
      )}
      onUpdatePack={async ({ name, usage, file }) => {
        if (file) {
          await roomBridge.updateRoomEmoticonPackFile(
            room.client_id,
            room.room_id,
            pack.state_key,
            name,
            usage,
            file,
          );
          return;
        }
        await roomBridge.updateRoomEmoticonPack(
          room.client_id,
          room.room_id,
          pack.state_key,
          name,
          usage,
          undefined,
          undefined,
        );
      }}
      onDeletePack={async () => {
        await roomBridge.deleteRoomEmoticonPack(room.client_id, room.room_id, pack.state_key);
      }}
      onUploadItem={async (shortcode, file) => {
        await roomBridge.createRoomEmoticonFile(
          room.client_id,
          room.room_id,
          pack.state_key,
          shortcode,
          pack.usage,
          file,
        );
      }}
      renderItem={(emoticon, { existingShortcodes }) => (
        <RoomEmoticonCard
          key={`${pack.state_key}:${emoticon.shortcode}`}
          room={room}
          pack={pack}
          existingShortcodes={existingShortcodes}
          editable={editable}
          emoticon={emoticon}
          actions={{ busyKey, setBusyKey, onChanged, onError }}
          repair={{
            canRepair,
            repairRequest: emoticon.emoji_id ? repairRequestByEmojiId.get(emoticon.emoji_id) ?? null : null,
            isOrphaned: emoticon.emoji_id ? orphanedEmojiIds.has(emoticon.emoji_id) : false,
            onRequestRepair,
            onClearRepairRequest,
          }}
        />
      )}
    />
  );
}
