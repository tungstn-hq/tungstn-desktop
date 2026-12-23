import {
  commandIds,
  soundboardFavoriteCommandIds,
} from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";
import type {
  AccountSoundboardState,
  RoomSoundboardPolicy,
  RoomSoundboardState,
  SoundboardItem,
  SoundboardPack,
  SoundboardPickerCatalog,
  SoundboardPickerSound,
} from "@/core/types";
import { soundboardAudioEngine } from "../audio/soundboard-audio-engine";
import {
  soundboardRoomStateKey,
  useSoundboardStore,
  type ActiveVoiceSoundboardContext,
  type SoundboardStore,
} from "../state/soundboard-store";
import { getActiveVoiceSoundboardContext } from "../state/soundboard-voice-lifecycle";

const DEFAULT_POLICY: RoomSoundboardPolicy = {
  enabled: true,
  allow_external_sounds: true,
  play_power_level: 0,
  version: 1,
};

export interface ResolvedFavoriteSlotSound {
  pack: SoundboardPack;
  item: SoundboardItem;
  displayName: string;
}

export interface ResolveFavoriteSlotSoundParams {
  accountState: AccountSoundboardState | undefined;
  roomState: RoomSoundboardState | undefined;
  pickerCatalog?: SoundboardPickerCatalog | undefined;
  roomId: string;
  slotIndex: number;
  allowExternalSounds: boolean;
}

function findSoundInPickerCatalog(
  pickerCatalog: SoundboardPickerCatalog | undefined,
  roomId: string,
  packKey: string,
  shortcode: string,
): SoundboardPickerSound | null {
  if (!pickerCatalog) return null;
  for (const section of pickerCatalog.sections) {
    for (const sound of section.sounds) {
      if (
        sound.room_id === roomId
        && sound.pack_key === packKey
        && sound.item.shortcode === shortcode
      ) {
        return sound;
      }
    }
    for (const roomGroup of section.rooms) {
      for (const sound of roomGroup.sounds) {
        if (
          sound.room_id === roomId
          && sound.pack_key === packKey
          && sound.item.shortcode === shortcode
        ) {
          return sound;
        }
      }
    }
  }
  return null;
}

export function resolveFavoriteSlotSound(
  params: ResolveFavoriteSlotSoundParams,
): ResolvedFavoriteSlotSound | null {
  const {
    accountState,
    roomState,
    pickerCatalog,
    roomId,
    slotIndex,
    allowExternalSounds,
  } = params;
  const favorites = accountState?.preferences.favorites ?? [];
  if (
    !Number.isInteger(slotIndex)
    || slotIndex < 0
    || slotIndex >= favorites.length
  ) {
    return null;
  }
  const ref = favorites[slotIndex];
  if (!ref) {
    return null;
  }

  const roomPacks = roomState?.packs ?? [];
  const parentSpacePacks = roomState?.parent_space_packs ?? [];
  const personalPacks = accountState?.personal_packs ?? [];
  const subscribedPacks = accountState?.subscribed_packs ?? [];
  const builtinPacks = accountState?.builtin_packs ?? [];

  const localAllowedMxcs = new Set<string>();
  for (const pack of roomPacks) {
    for (const sound of pack.sounds) {
      localAllowedMxcs.add(sound.url);
    }
  }
  for (const pack of parentSpacePacks) {
    for (const sound of pack.sounds) {
      if (!sound.has_encrypted_file) {
        localAllowedMxcs.add(sound.url);
      }
    }
  }

  const allPacks = [
    ...roomPacks,
    ...parentSpacePacks,
    ...personalPacks,
    ...subscribedPacks,
    ...builtinPacks,
  ];
  for (const pack of allPacks) {
    if (pack.room_id !== ref.room_id || pack.pack_key !== ref.pack_key) {
      continue;
    }
    const item = pack.sounds.find((sound) => sound.shortcode === ref.shortcode);
    if (!item) {
      continue;
    }
    // Strict-E2EE clips are strictly room-only: never trigger them from another room.
    if (item.has_encrypted_file && pack.room_id !== roomId) {
      return null;
    }
    if (!allowExternalSounds) {
      const isRoomOrSpace =
        pack.scope === "room"
        || pack.scope === "parent_space"
        || localAllowedMxcs.has(item.url);
      if (!isRoomOrSpace) {
        return null;
      }
    }
    return {
      pack,
      item,
      displayName: item.body?.trim() || item.shortcode,
    };
  }

  const catalogMatch = findSoundInPickerCatalog(
    pickerCatalog,
    ref.room_id,
    ref.pack_key,
    ref.shortcode,
  );
  if (!catalogMatch) {
    return null;
  }
  if (catalogMatch.item.has_encrypted_file && catalogMatch.room_id !== roomId) {
    return null;
  }
  if (!allowExternalSounds) {
    const isLocalAllowed =
      !catalogMatch.is_external || localAllowedMxcs.has(catalogMatch.item.url);
    if (!isLocalAllowed) {
      return null;
    }
  }
  return {
    pack: {
      room_id: catalogMatch.room_id,
      pack_key: catalogMatch.pack_key,
      scope: catalogMatch.scope,
      display_name: catalogMatch.pack_display_name ?? null,
      avatar_url: null,
      attribution: null,
      shared_room_id: null,
      can_edit: false,
      sounds: [catalogMatch.item],
      raw_content_bytes: 0,
    },
    item: catalogMatch.item,
    displayName: catalogMatch.item.body?.trim() || catalogMatch.item.shortcode,
  };
}

export interface SoundboardCommandDeps {
  soundboardStore?: SoundboardStore;
  stopPreview?: () => void;
  getActiveVoiceContext?: () => ActiveVoiceSoundboardContext | null;
}

export function createSoundboardCommands(
  deps: SoundboardCommandDeps = {},
): AppCommand[] {
  const store = deps.soundboardStore ?? useSoundboardStore;
  const stopPreview = deps.stopPreview ?? (() => soundboardAudioEngine.stopPreview());
  const getVoiceContext =
    deps.getActiveVoiceContext ?? getActiveVoiceSoundboardContext;

  const favoriteCommands: AppCommand[] = soundboardFavoriteCommandIds.map(
    (commandId, slotIndex) => {
      const slotNumber = slotIndex + 1;
      return {
        id: commandId,
        title: `Play favorite sound ${slotNumber}`,
        domain: "soundboard",
        keywords: [
          "soundboard",
          "favorite",
          "sound",
          "audio",
          "hotkey",
          String(slotNumber),
        ],
        canRun: () => getVoiceContext() !== null,
        run: async () => {
          const initialVoice = getVoiceContext();
          if (!initialVoice) {
            return;
          }
          if (
            initialVoice.isDeafened
            || initialVoice.canPublishData === false
            || initialVoice.soundboardPolicy?.enabled === false
          ) {
            return;
          }

          const { clientId, roomId } = initialVoice;
          const roomKey = soundboardRoomStateKey(clientId, roomId);
          const state = store.getState();

          const loads: Promise<unknown>[] = [];
          if (!state.accountStateByClient[clientId]) {
            loads.push(
              state.loadAccountSoundboardState(clientId).catch((error) => {
                console.warn(
                  "[soundboard-commands] Failed loading account soundboard state for hotkey",
                  { clientId, slotNumber, error },
                );
              }),
            );
          }
          if (!state.roomStateByKey[roomKey]) {
            loads.push(
              state.loadRoomSoundboardState(clientId, roomId).catch((error) => {
                console.warn(
                  "[soundboard-commands] Failed loading room soundboard state for hotkey",
                  { clientId, roomId, slotNumber, error },
                );
              }),
            );
          }
          if (loads.length > 0) {
            await Promise.all(loads);
          }

          let currentVoice = getVoiceContext();
          if (
            !currentVoice
            || currentVoice.clientId !== clientId
            || currentVoice.roomId !== roomId
            || currentVoice.isDeafened
            || currentVoice.canPublishData === false
          ) {
            return;
          }

          let latestState = store.getState();
          let accountState = latestState.accountStateByClient[clientId];
          let roomState = latestState.roomStateByKey[roomKey];
          let pickerCatalog = latestState.pickerCatalogByKey[roomKey];
          const effectivePolicy =
            currentVoice.soundboardPolicy ?? roomState?.policy ?? DEFAULT_POLICY;
          if (!effectivePolicy.enabled) {
            return;
          }

          let resolved = resolveFavoriteSlotSound({
            accountState,
            roomState,
            pickerCatalog,
            roomId,
            slotIndex,
            allowExternalSounds: effectivePolicy.allow_external_sounds,
          });
          if (!resolved && !pickerCatalog && accountState?.preferences.favorites[slotIndex]) {
            try {
              await latestState.loadPickerCatalog(clientId, roomId);
            } catch (error) {
              console.warn(
                "[soundboard-commands] Failed loading picker catalog for favorite hotkey",
                { clientId, roomId, slotNumber, error },
              );
            }
            const refreshedVoice = getVoiceContext();
            if (
              !refreshedVoice
              || refreshedVoice.clientId !== clientId
              || refreshedVoice.roomId !== roomId
              || refreshedVoice.isDeafened
              || refreshedVoice.canPublishData === false
            ) {
              return;
            }
            currentVoice = refreshedVoice;
            latestState = store.getState();
            accountState = latestState.accountStateByClient[clientId];
            roomState = latestState.roomStateByKey[roomKey];
            pickerCatalog = latestState.pickerCatalogByKey[roomKey];
            const refreshedPolicy =
              refreshedVoice.soundboardPolicy ?? roomState?.policy ?? DEFAULT_POLICY;
            if (!refreshedPolicy.enabled) {
              return;
            }
            resolved = resolveFavoriteSlotSound({
              accountState,
              roomState,
              pickerCatalog,
              roomId,
              slotIndex,
              allowExternalSounds: refreshedPolicy.allow_external_sounds,
            });
          }
          if (!resolved) {
            return;
          }

          stopPreview();
          try {
            await latestState.triggerSound({
              clientId,
              roomId,
              mxc: resolved.item.url,
              shortcode: resolved.item.shortcode,
              body: resolved.displayName,
              emoji: resolved.item.emoji ?? null,
              emojiUrl: resolved.item.emoji_url ?? null,
              sha256: resolved.item.sha256 ?? null,
              volume: resolved.item.volume,
              durationMs: resolved.item.duration_ms ?? null,
              activeVoice: currentVoice,
            });
          } catch (error) {
            console.warn(
              "[soundboard-commands] Favorite sound hotkey trigger failed",
              { clientId, roomId, slotNumber, shortcode: resolved.item.shortcode, error },
            );
          }
        },
      };
    },
  );

  const stopAllCommand: AppCommand = {
    id: commandIds.soundboardStopAll,
    title: "Stop all soundboard audio",
    domain: "soundboard",
    keywords: ["soundboard", "stop", "silence", "mute", "audio", "panic"],
    canRun: () => true,
    run: async () => {
      stopPreview();
      const state = store.getState();
      state.stopAllLocal();
      const activeVoice = getVoiceContext();
      if (!activeVoice) {
        return;
      }
      try {
        await state.stopAllOwn(
          activeVoice.clientId,
          activeVoice.roomId,
          activeVoice,
        );
      } catch (error) {
        console.warn("[soundboard-commands] Failed stopping own soundboard clips", {
          clientId: activeVoice.clientId,
          roomId: activeVoice.roomId,
          error,
        });
      }
    },
  };

  return [...favoriteCommands, stopAllCommand];
}

export const soundboardCommands: AppCommand[] = createSoundboardCommands();
