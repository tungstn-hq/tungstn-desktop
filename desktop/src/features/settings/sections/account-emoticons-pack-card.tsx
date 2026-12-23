import { useTranslation } from "react-i18next";
import * as profileBridge from "@/core/bridge/profile";
import type { EmoticonPack } from "@/core/types";
import { EmoticonPackCard } from "@/shared/emoticon-pack-card";
import { scopedMediaUrl } from "@/shared/media-thumbnail-cache-url";
import { AccountEmoticonCard } from "./account-emoticons-item-card";

interface AccountPackCardProps {
  clientId: string;
  pack: EmoticonPack;
  busyKey: string | null;
  setBusyKey: (value: string | null) => void;
  onChanged: () => Promise<void>;
  onError: (value: string | null) => void;
}

export function AccountPackCard({
  clientId,
  pack,
  busyKey,
  setBusyKey,
  onChanged,
  onError,
}: AccountPackCardProps) {
  const { t } = useTranslation();
  const packAvatarSrc = pack.avatar_url ? scopedMediaUrl(clientId, pack.avatar_url) : null;

  return (
    <EmoticonPackCard
      pack={pack}
      avatarSrc={packAvatarSrc}
      busyKey={busyKey}
      setBusyKey={setBusyKey}
      onChanged={onChanged}
      onError={onError}
      addEmojiLabel={t("settings.account.emoticons.emoji.addEmoji", { defaultValue: "Add Emoji" })}
      editPackLabel={t("settings.account.emoticons.personalPacks.editPack", { defaultValue: "Edit Pack" })}
      savePackLabel={t("settings.account.emoticons.personalPacks.savePack", { defaultValue: "Save Pack" })}
      onUpdatePack={async ({ name, usage, file }) => {
        if (file) {
          await profileBridge.updateAccountEmoticonPackFile(
            clientId,
            pack.state_key,
            name,
            usage,
            file,
          );
          return;
        }
        await profileBridge.updateAccountEmoticonPack(
          clientId,
          pack.state_key,
          name,
          usage,
          undefined,
          undefined,
        );
      }}
      onDeletePack={async () => {
        await profileBridge.deleteAccountEmoticonPack(clientId, pack.state_key);
      }}
      onUploadItem={async (shortcode, file) => {
        await profileBridge.createAccountEmoticonFile(
          clientId,
          pack.state_key,
          shortcode,
          pack.usage,
          file,
        );
      }}
      renderItem={(emoticon, { existingShortcodes }) => (
        <AccountEmoticonCard
          key={`${pack.state_key}:${emoticon.shortcode}`}
          clientId={clientId}
          pack={pack}
          existingShortcodes={existingShortcodes}
          busyKey={busyKey}
          setBusyKey={setBusyKey}
          onChanged={onChanged}
          onError={onError}
          shortcode={emoticon.shortcode}
          displayName={emoticon.display_name}
          usage={pack.usage}
          url={emoticon.url}
        />
      )}
    />
  );
}
