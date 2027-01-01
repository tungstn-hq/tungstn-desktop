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
  const packAvatarSrc = pack.avatar_url ? scopedMediaUrl(room.client_id, pack.avatar_url) : null;
  let favoriteLabel: string = t("roomEmoticons.actions.favorite", { defaultValue: "Favorite" });
  if (isTogglingFavorite) {
    favoriteLabel = t("common.status.savingEllipsis", { defaultValue: "Saving..." });
  } else if (isFavorited) {
    favoriteLabel = t("roomEmoticons.actions.favorited", { defaultValue: "Favorited" });
  }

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
