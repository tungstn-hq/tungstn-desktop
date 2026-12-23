import { commands } from "../../generated/bindings";
import type {
  AccountSoundboardState,
  RoomSoundboardPolicy,
  RoomSoundboardState,
  SharedSoundboardPackResult,
  SoundboardPack,
  SoundboardPickerCatalog,
  SoundboardPreferences,
  SoundboardPrefetchItem,
  SoundboardPrefetchResult,
  SoundboardStopResult,
  SoundboardTriggerResult,
  SubscribedSoundboardPackRef,
} from "../types";
import { requireElectronApi } from "../platform/electron-api";
import { unwrap } from "./common";

export interface SoundboardAudioSource {
  accountId: string;
  mxc: string;
  sha256?: string | null;
  roomId?: string | null;
}

function normalizeSoundboardIpcError(error: unknown): Error {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const cleaned = rawMessage.replace(
    /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/,
    "",
  );
  return new Error(cleaned || "Soundboard audio fetch failed");
}

/** Read verified soundboard audio bytes over sender-authenticated Electron IPC. */
export async function readSoundboardAudioBytes(
  source: SoundboardAudioSource,
): Promise<ArrayBuffer> {
  const api = requireElectronApi("Soundboard audio");
  const trimmedSha = source.sha256?.trim();
  const trimmedRoomId = source.roomId?.trim();
  try {
    const result = await api.readSoundboardAudio({
      accountId: source.accountId,
      mxc: source.mxc,
      ...(trimmedSha ? { sha256: trimmedSha } : {}),
      ...(trimmedRoomId ? { roomId: trimmedRoomId } : {}),
    });
    const { bytes } = result;
    return bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    );
  } catch (error) {
    throw normalizeSoundboardIpcError(error);
  }
}

export async function getAccountSoundboardState(
  clientId: string,
): Promise<AccountSoundboardState> {
  return unwrap(await commands.getAccountSoundboardState(clientId));
}

export async function createPersonalSoundboardPack(
  clientId: string,
  displayName: string,
  packKey: string | null = null,
  avatarBytes: number[] | null = null,
  attribution: string | null = null,
): Promise<AccountSoundboardState> {
  return unwrap(
    await commands.createPersonalSoundboardPack(
      clientId,
      displayName,
      packKey,
      avatarBytes,
      attribution,
    ),
  );
}

export async function updatePersonalSoundboardPack(
  clientId: string,
  packKey: string,
  displayName: string | null = null,
  avatarBytes: number[] | null = null,
  clearAvatar: boolean | null = null,
  attribution: string | null = null,
): Promise<AccountSoundboardState> {
  return unwrap(
    await commands.updatePersonalSoundboardPack(
      clientId,
      packKey,
      displayName,
      avatarBytes,
      clearAvatar,
      attribution,
    ),
  );
}

export async function deletePersonalSoundboardPack(
  clientId: string,
  packKey: string,
): Promise<AccountSoundboardState> {
  return unwrap(
    await commands.deletePersonalSoundboardPack(clientId, packKey),
  );
}

export async function addPersonalSoundboardSound(
  clientId: string,
  packKey: string,
  shortcode: string,
  body: string,
  audioBytes: number[],
  emoji: string | null = null,
  emojiUrl: string | null = null,
  volume: number | null = null,
  durationMs: number | null = null,
): Promise<SoundboardPack> {
  return unwrap(
    await commands.addPersonalSoundboardSound(
      clientId,
      packKey,
      shortcode,
      body,
      audioBytes,
      emoji,
      emojiUrl,
      volume,
      durationMs,
    ),
  );
}

export async function updatePersonalSoundboardSound(
  clientId: string,
  packKey: string,
  shortcode: string,
  body: string | null = null,
  audioBytes: number[] | null = null,
  emoji: string | null = null,
  clearEmoji: boolean | null = null,
  emojiUrl: string | null = null,
  clearEmojiUrl: boolean | null = null,
  volume: number | null = null,
  durationMs: number | null = null,
): Promise<SoundboardPack> {
  return unwrap(
    await commands.updatePersonalSoundboardSound(
      clientId,
      packKey,
      shortcode,
      body,
      audioBytes,
      emoji,
      clearEmoji,
      emojiUrl,
      clearEmojiUrl,
      volume,
      durationMs,
    ),
  );
}

export async function deletePersonalSoundboardSound(
  clientId: string,
  packKey: string,
  shortcode: string,
): Promise<SoundboardPack> {
  return unwrap(
    await commands.deletePersonalSoundboardSound(clientId, packKey, shortcode),
  );
}

export async function subscribeSoundboardPack(
  clientId: string,
  roomId: string,
  packKey: string,
): Promise<SubscribedSoundboardPackRef[]> {
  return unwrap(
    await commands.subscribeSoundboardPack(clientId, roomId, packKey),
  );
}

export async function unsubscribeSoundboardPack(
  clientId: string,
  roomId: string,
  packKey: string,
): Promise<SubscribedSoundboardPackRef[]> {
  return unwrap(
    await commands.unsubscribeSoundboardPack(clientId, roomId, packKey),
  );
}

export async function setSoundboardPreferences(
  clientId: string,
  preferences: SoundboardPreferences,
): Promise<SoundboardPreferences> {
  return unwrap(
    await commands.setSoundboardPreferences(clientId, preferences),
  );
}

export async function recreatePersonalSoundboardVault(
  clientId: string,
  purgeMissingRefs: boolean,
): Promise<AccountSoundboardState> {
  return unwrap(
    await commands.recreatePersonalSoundboardVault(clientId, purgeMissingRefs),
  );
}

export async function sharePersonalSoundboardPack(
  clientId: string,
  packKey: string,
  inviteUserIds: string[] = [],
): Promise<SharedSoundboardPackResult> {
  return unwrap(
    await commands.sharePersonalSoundboardPack(clientId, packKey, inviteUserIds),
  );
}

export async function getRoomSoundboardState(
  clientId: string,
  roomId: string,
): Promise<RoomSoundboardState> {
  return unwrap(await commands.getRoomSoundboardState(clientId, roomId));
}

export async function getSoundboardPickerCatalog(
  clientId: string,
  roomId: string,
): Promise<SoundboardPickerCatalog> {
  return unwrap(await commands.getSoundboardPickerCatalog(clientId, roomId));
}

export async function createRoomSoundboardPack(
  clientId: string,
  roomId: string,
  displayName: string,
  packKey: string | null = null,
  avatarBytes: number[] | null = null,
  attribution: string | null = null,
): Promise<RoomSoundboardState> {
  return unwrap(
    await commands.createRoomSoundboardPack(
      clientId,
      roomId,
      displayName,
      packKey,
      avatarBytes,
      attribution,
    ),
  );
}

export async function updateRoomSoundboardPack(
  clientId: string,
  roomId: string,
  packKey: string,
  displayName: string | null = null,
  avatarBytes: number[] | null = null,
  clearAvatar: boolean | null = null,
  attribution: string | null = null,
): Promise<RoomSoundboardState> {
  return unwrap(
    await commands.updateRoomSoundboardPack(
      clientId,
      roomId,
      packKey,
      displayName,
      avatarBytes,
      clearAvatar,
      attribution,
    ),
  );
}

export async function deleteRoomSoundboardPack(
  clientId: string,
  roomId: string,
  packKey: string,
): Promise<RoomSoundboardState> {
  return unwrap(
    await commands.deleteRoomSoundboardPack(clientId, roomId, packKey),
  );
}

export async function addRoomSoundboardSound(
  clientId: string,
  roomId: string,
  packKey: string,
  shortcode: string,
  body: string,
  audioBytes: number[],
  emoji: string | null = null,
  emojiUrl: string | null = null,
  volume: number | null = null,
  durationMs: number | null = null,
  encryptAudio: boolean | null = null,
): Promise<SoundboardPack> {
  return unwrap(
    await commands.addRoomSoundboardSound(
      clientId,
      roomId,
      packKey,
      shortcode,
      body,
      audioBytes,
      emoji,
      emojiUrl,
      volume,
      durationMs,
      encryptAudio,
    ),
  );
}

export async function updateRoomSoundboardSound(
  clientId: string,
  roomId: string,
  packKey: string,
  shortcode: string,
  body: string | null = null,
  audioBytes: number[] | null = null,
  emoji: string | null = null,
  clearEmoji: boolean | null = null,
  emojiUrl: string | null = null,
  clearEmojiUrl: boolean | null = null,
  volume: number | null = null,
  durationMs: number | null = null,
  encryptAudio: boolean | null = null,
): Promise<SoundboardPack> {
  return unwrap(
    await commands.updateRoomSoundboardSound(
      clientId,
      roomId,
      packKey,
      shortcode,
      body,
      audioBytes,
      emoji,
      clearEmoji,
      emojiUrl,
      clearEmojiUrl,
      volume,
      durationMs,
      encryptAudio,
    ),
  );
}

export async function deleteRoomSoundboardSound(
  clientId: string,
  roomId: string,
  packKey: string,
  shortcode: string,
): Promise<SoundboardPack> {
  return unwrap(
    await commands.deleteRoomSoundboardSound(
      clientId,
      roomId,
      packKey,
      shortcode,
    ),
  );
}

export async function setRoomSoundboardPolicy(
  clientId: string,
  roomId: string,
  policy: RoomSoundboardPolicy,
): Promise<RoomSoundboardPolicy> {
  return unwrap(
    await commands.setRoomSoundboardPolicy(clientId, roomId, policy),
  );
}

export async function prefetchSoundboardPack(
  clientId: string,
  items: SoundboardPrefetchItem[],
): Promise<SoundboardPrefetchResult> {
  return unwrap(await commands.prefetchSoundboardPack(clientId, items));
}

export async function triggerRoomVoiceSoundboard(
  clientId: string,
  roomId: string,
  mxc: string,
  shortcode: string,
  body: string | null = null,
  emoji: string | null = null,
  sha256: string | null = null,
  volume: number | null = null,
  compatPcmBase64: string | null = null,
): Promise<SoundboardTriggerResult> {
  return unwrap(
    await commands.triggerRoomVoiceSoundboard(
      clientId,
      roomId,
      mxc,
      shortcode,
      body,
      emoji,
      sha256,
      volume,
      compatPcmBase64,
    ),
  );
}

export async function stopRoomVoiceSoundboard(
  clientId: string,
  roomId: string,
  playId: string | null = null,
  all: boolean | null = null,
): Promise<SoundboardStopResult> {
  return unwrap(
    await commands.stopRoomVoiceSoundboard(clientId, roomId, playId, all),
  );
}
