import { Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { EmoticonNewPackForm } from "@/shared/emoticon-new-pack-form";
import { EmoticonPacksEmptyState } from "@/shared/emoticon-pack-controls";
import { SettingsPanel, SettingsPanelHeading } from "@/shared/settings-shell";
import { PackCard } from "./room-emoticon-pack-card";
import { RoomEmoticonsOverview } from "./room-emoticons-settings-panels";
import {
  useRoomEmoticonsSettings,
  type EmoticonTargetRoom,
} from "./room-emoticons-settings-state";

interface RoomEmoticonsSettingsProps {
  room: EmoticonTargetRoom;
  scope?: "room" | "space";
}

export function RoomEmoticonsSettings({ room, scope = "room" }: RoomEmoticonsSettingsProps) {
  const { t } = useTranslation();
  const emoticons = useRoomEmoticonsSettings(room);
  const isSpace = scope === "space";
  const headingTitle = isSpace
    ? t("spaceSettings.emoticons.packsHeading", { defaultValue: "Space packs" })
    : t("roomEmoticons.packs.title", { defaultValue: "Room packs" });
  const headingDescription = isSpace
    ? t("spaceSettings.emoticons.description", {
        defaultValue: "Emoji and sticker packs stored in this Space are automatically inherited by all rooms inside it.",
      })
    : undefined;
  let emptyPacksMessage: string;
  if (isSpace) {
    emptyPacksMessage = emoticons.canEdit
      ? t("spaceSettings.emoticons.empty.editable", { defaultValue: "No space emoji packs yet." })
      : t("spaceSettings.emoticons.empty.readonly", { defaultValue: "This space does not expose any custom emoji packs." });
  } else {
    emptyPacksMessage = emoticons.canEdit
      ? t("roomEmoticons.empty.editable", { defaultValue: "No room emoji packs yet." })
      : t("roomEmoticons.empty.readonly", { defaultValue: "This room does not expose any custom emoji packs." });
  }
  const loadingMessage = isSpace
    ? t("spaceSettings.emoticons.status.loading", { defaultValue: "Loading space emoticons..." })
    : t("roomEmoticons.status.loading", { defaultValue: "Loading room emoticons..." });

  return (
    <div className="space-y-10">
      <SettingsPanel
        heading={(
          <SettingsPanelHeading
            title={headingTitle}
            description={headingDescription}
          />
        )}
      >
        <RoomEmoticonsOverview diagnostics={emoticons.diagnostics} scope={scope} />

        {emoticons.error ? (
          <div role="alert" className="break-words rounded-lg bg-destructive/10 px-4 py-3 text-sm text-destructive">
            {emoticons.error}
          </div>
        ) : null}

        {emoticons.canEdit && !emoticons.createPack.isOpen && (
          <Button
            type="button"
            onClick={emoticons.createPack.open}
            disabled={emoticons.busyKey !== null}
          >
            <Plus className="h-4 w-4" />
            {t("roomEmoticons.actions.newPack", { defaultValue: "New Pack" })}
          </Button>
        )}

        {emoticons.canEdit && emoticons.createPack.isOpen && (
          <EmoticonNewPackForm
            name={emoticons.createPack.name}
            usage={emoticons.createPack.usage}
            file={emoticons.createPack.file}
            busy={emoticons.createPack.isBusy}
            packNamePlaceholder={t("roomEmoticons.placeholders.packName", { defaultValue: "Pack name" })}
            createLabel={t("roomEmoticons.actions.createPack", { defaultValue: "Create Pack" })}
            onNameChange={emoticons.createPack.setName}
            onUsageChange={emoticons.createPack.setUsage}
            onFileChange={emoticons.createPack.setFile}
            onError={emoticons.setError}
            onCreate={() => { void emoticons.createPack.create(); }}
            onCancel={emoticons.createPack.cancel}
          />
        )}

        {emoticons.isLoading && emoticons.state === null ? (
          <p className="text-sm text-muted-foreground">
            {loadingMessage}
          </p>
        ) : null}

        {!emoticons.isLoading && emoticons.sortedPacks.length === 0 ? (
          <EmoticonPacksEmptyState>{emptyPacksMessage}</EmoticonPacksEmptyState>
        ) : null}

        {emoticons.sortedPacks.length > 0 && (
          <div className="space-y-4">
            {emoticons.sortedPacks.map((pack) => (
              <PackCard
                key={pack.state_key}
                room={room}
                pack={pack}
                editable={emoticons.canEdit}
                canRepair={emoticons.canRepair}
                isFavorited={emoticons.favoriteStateKeys.has(pack.state_key)}
                repairRequestByEmojiId={emoticons.repairRequestByEmojiId}
                orphanedEmojiIds={emoticons.orphanedEmojiIds}
                busyKey={emoticons.busyKey}
                setBusyKey={emoticons.setBusyKey}
                onChanged={emoticons.reload}
                onError={emoticons.setError}
                onToggleFavorite={emoticons.toggleFavoritePack}
                onRequestRepair={emoticons.requestRepair}
                onClearRepairRequest={emoticons.clearRepairRequest}
              />
            ))}
          </div>
        )}
      </SettingsPanel>
    </div>
  );
}
