import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SoundboardPack } from "@/core/types";
import {
  SoundboardPackManager,
  soundboardRoomStateKey,
  useSoundboardStore,
  type SoundboardUploadSubmitPayload,
} from "@/features/soundboard";
import { SettingsPanel, SettingsPanelHeading } from "@/shared/settings-shell";
import type { SpaceSettingsContext } from "../../context/space-settings-context";

export function SpaceSoundboardSettingsTab({ space }: SpaceSettingsContext) {
  const { t } = useTranslation();
  const [loadError, setLoadError] = useState<string | null>(null);
  const spaceKey = soundboardRoomStateKey(space.client_id, space.space_id);
  const spaceState = useSoundboardStore((state) => state.roomStateByKey[spaceKey]);
  const loadingSpace = useSoundboardStore(
    (state) => state.loadingRoomByKey[spaceKey] === true,
  );
  const accountState = useSoundboardStore(
    (state) => state.accountStateByClient[space.client_id],
  );

  const loadRoomSoundboardState = useSoundboardStore(
    (state) => state.loadRoomSoundboardState,
  );
  const loadAccountSoundboardState = useSoundboardStore(
    (state) => state.loadAccountSoundboardState,
  );
  const createRoomPack = useSoundboardStore((state) => state.createRoomPack);
  const updateRoomPack = useSoundboardStore((state) => state.updateRoomPack);
  const deleteRoomPack = useSoundboardStore((state) => state.deleteRoomPack);
  const addRoomSound = useSoundboardStore((state) => state.addRoomSound);
  const updateRoomSound = useSoundboardStore((state) => state.updateRoomSound);
  const deleteRoomSound = useSoundboardStore((state) => state.deleteRoomSound);
  const subscribePack = useSoundboardStore((state) => state.subscribePack);
  const unsubscribePack = useSoundboardStore((state) => state.unsubscribePack);

  // Load space soundboard packs once per (client_id, space_id).
  useEffect(() => {
    let active = true;
    setLoadError(null);
    void loadRoomSoundboardState(space.client_id, space.space_id)
      .then(() => {
        if (active) setLoadError(null);
      })
      .catch((err) => {
        if (!active) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [loadRoomSoundboardState, space.client_id, space.space_id]);

  // Independently load account soundboard state once per client_id if not yet loaded.
  useEffect(() => {
    const snapshot = useSoundboardStore.getState();
    if (
      !snapshot.accountStateByClient[space.client_id]
      && !snapshot.loadingAccountByClient[space.client_id]
    ) {
      void loadAccountSoundboardState(space.client_id).catch(() => undefined);
    }
  }, [loadAccountSoundboardState, space.client_id]);

  const handleSubscribeToggle = async (
    pack: SoundboardPack,
    subscribed: boolean,
  ) => {
    if (subscribed) {
      await subscribePack(space.client_id, pack.room_id, pack.pack_key);
    } else {
      await unsubscribePack(space.client_id, pack.room_id, pack.pack_key);
    }
  };

  return (
    <div className="space-y-10">
      <SettingsPanel
        heading={(
          <SettingsPanelHeading
            title={t("spaceSettings.soundboard.packsHeading", {
              defaultValue: "Space Soundboard Packs",
            })}
            description={t("spaceSettings.soundboard.description", {
              defaultValue:
                "Soundboard packs stored in this Space are automatically inherited by all voice rooms inside it.",
            })}
          />
        )}
      >
        {loadError ? (
          <div
            role="alert"
            className="break-words rounded-lg bg-destructive/10 px-4 py-3 text-sm text-destructive"
          >
            {loadError}
          </div>
        ) : null}

        <SoundboardPackManager
          clientId={space.client_id}
          roomId={space.space_id}
          scope="space"
          packs={spaceState?.packs ?? []}
          canEdit={Boolean(spaceState?.can_edit)}
          loading={loadingSpace}
          subscribedRefs={accountState?.subscribed_refs ?? []}
          onSubscribeToggle={handleSubscribeToggle}
          onCreatePack={async (displayName, attribution) => {
            await createRoomPack(
              space.client_id,
              space.space_id,
              displayName,
              null,
              null,
              attribution,
            );
          }}
          onUpdatePack={async (packKey, displayName, attribution) => {
            await updateRoomPack(
              space.client_id,
              space.space_id,
              packKey,
              displayName,
              null,
              null,
              attribution,
            );
          }}
          onDeletePack={async (packKey) => {
            await deleteRoomPack(space.client_id, space.space_id, packKey);
          }}
          onAddSound={async (packKey, payload: SoundboardUploadSubmitPayload) => {
            if (!payload.audioBytes) return;
            await addRoomSound(
              space.client_id,
              space.space_id,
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
            await updateRoomSound(
              space.client_id,
              space.space_id,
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
            await deleteRoomSound(
              space.client_id,
              space.space_id,
              packKey,
              shortcode,
            );
          }}
        />
      </SettingsPanel>
    </div>
  );
}
