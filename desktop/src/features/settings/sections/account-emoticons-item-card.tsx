import * as profileBridge from "@/core/bridge/profile";
import type { EmoticonPack, EmoticonUsage } from "@/core/types";
import { EmoticonItemCard } from "@/shared/emoticon-item-card";
import { scopedMediaUrl } from "@/shared/media-thumbnail-cache-url";

interface AccountEmoticonCardProps {
  clientId: string;
  pack: EmoticonPack;
  existingShortcodes: ReadonlySet<string>;
  busyKey: string | null;
  setBusyKey: (value: string | null) => void;
  onChanged: () => Promise<void>;
  onError: (value: string | null) => void;
  shortcode: string;
  displayName: string | null;
  usage: EmoticonUsage;
  url: string;
}

export function AccountEmoticonCard({
  clientId,
  pack,
  existingShortcodes,
  busyKey,
  setBusyKey,
  onChanged,
  onError,
  shortcode,
  displayName,
  usage,
  url,
}: AccountEmoticonCardProps) {
  return (
    <EmoticonItemCard
      packStateKey={pack.state_key}
      packName={pack.name}
      shortcode={shortcode}
      displayName={displayName}
      usage={usage}
      imageSrc={scopedMediaUrl(clientId, url)}
      existingShortcodes={existingShortcodes}
      busyKey={busyKey}
      setBusyKey={setBusyKey}
      onChanged={onChanged}
      onError={onError}
      onUpdate={async ({ nextShortcode, file }) => {
        if (file) {
          await profileBridge.updateAccountEmoticonFile(
            clientId,
            pack.state_key,
            shortcode,
            nextShortcode,
            pack.usage,
            file,
          );
          return;
        }
        await profileBridge.updateAccountEmoticon(
          clientId,
          pack.state_key,
          shortcode,
          nextShortcode,
          pack.usage,
          undefined,
          undefined,
        );
      }}
      onDelete={async () => {
        await profileBridge.deleteAccountEmoticon(clientId, pack.state_key, shortcode);
      }}
    />
  );
}
