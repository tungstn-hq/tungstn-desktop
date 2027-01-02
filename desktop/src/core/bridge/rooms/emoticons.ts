import { commands } from "../../../generated/bindings";
import { getElectronApi } from "../../platform/electron-api";
import { takeUploadGrant } from "../../platform/upload-files";
import type {
  EmoticonUsage,
  RoomEmoticonState,
  TungstnEmojiMeta,
  TungstnEmojiRepair,
  TungstnEmojiRepairRequest,
} from "../../types";
import { rethrowCommandError, unwrap } from "../common";

export async function getRoomEmoticonState(
  clientId: string,
  roomId: string,
  options?: { localOnly?: boolean },
): Promise<RoomEmoticonState> {
  return unwrap(
    await commands.getRoomEmoticonState(
      clientId,
      roomId,
      options?.localOnly === true ? true : undefined,
    ),
  );
}

export async function createRoomEmoticonPack(
  clientId: string,
  roomId: string,
  name: string,
  usage: EmoticonUsage,
  avatarBytes?: number[] | null,
  avatarMimeType?: string | null,
): Promise<void> {
  unwrap(
    await commands.createRoomEmoticonPack(
      clientId,
      roomId,
      name,
      usage,
      avatarBytes ?? null,
      avatarMimeType ?? null,
    ),
  );
}

export async function createRoomEmoticonPackFile(
  clientId: string,
  roomId: string,
  name: string,
  usage: EmoticonUsage,
  avatarFile: File,
): Promise<void> {
  const api = getElectronApi();
  const mimeType = avatarFile.type || "application/octet-stream";
  if (api?.uploadEmoticonFile) {
    try {
      await api.uploadEmoticonFile({
        ...takeUploadGrant(avatarFile),
        kind: "create-room-pack",
        clientId,
        roomId,
        name,
        usage,
        file: avatarFile,
        mimeType,
      });
      return;
    } catch (error) {
      rethrowCommandError(error);
    }
  }
  const bytes = Array.from(new Uint8Array(await avatarFile.arrayBuffer()));
  await createRoomEmoticonPack(clientId, roomId, name, usage, bytes, mimeType);
}

export async function updateRoomEmoticonPack(
  clientId: string,
  roomId: string,
  stateKey: string,
  name: string,
  usage: EmoticonUsage,
  avatarBytes?: number[] | null,
  avatarMimeType?: string | null,
): Promise<void> {
  unwrap(
    await commands.updateRoomEmoticonPack(
      clientId,
      roomId,
      stateKey,
      name,
      usage,
      avatarBytes ?? null,
      avatarMimeType ?? null,
    ),
  );
}

export async function updateRoomEmoticonPackFile(
  clientId: string,
  roomId: string,
  stateKey: string,
  name: string,
  usage: EmoticonUsage,
  avatarFile: File,
): Promise<void> {
  const api = getElectronApi();
  const mimeType = avatarFile.type || "application/octet-stream";
  if (api?.uploadEmoticonFile) {
    try {
      await api.uploadEmoticonFile({
        ...takeUploadGrant(avatarFile),
        kind: "update-room-pack",
        clientId,
        roomId,
        stateKey,
        name,
        usage,
        file: avatarFile,
        mimeType,
      });
      return;
    } catch (error) {
      rethrowCommandError(error);
    }
  }
  const bytes = Array.from(new Uint8Array(await avatarFile.arrayBuffer()));
  await updateRoomEmoticonPack(clientId, roomId, stateKey, name, usage, bytes, mimeType);
}

export async function deleteRoomEmoticonPack(
  clientId: string,
  roomId: string,
  stateKey: string,
): Promise<void> {
  unwrap(await commands.deleteRoomEmoticonPack(clientId, roomId, stateKey));
}

export async function migrateRoomEmoticonPack(
  clientId: string,
  roomId: string,
  stateKey: string,
): Promise<void> {
  unwrap(await commands.migrateRoomEmoticonPack(clientId, roomId, stateKey));
}

export async function createRoomEmoticon(
  clientId: string,
  roomId: string,
  stateKey: string,
  shortcode: string,
  usage: EmoticonUsage,
  data: number[],
  mimeType: string,
): Promise<void> {
  unwrap(
    await commands.createRoomEmoticon(
      clientId,
      roomId,
      stateKey,
      shortcode,
      usage,
      data,
      mimeType,
    ),
  );
}

export async function createRoomEmoticonFile(
  clientId: string,
  roomId: string,
  stateKey: string,
  shortcode: string,
  usage: EmoticonUsage,
  file: File,
): Promise<void> {
  const api = getElectronApi();
  const mimeType = file.type || "application/octet-stream";
  if (api?.uploadEmoticonFile) {
    try {
      await api.uploadEmoticonFile({
        ...takeUploadGrant(file),
        kind: "create-room-emoticon",
        clientId,
        roomId,
        stateKey,
        shortcode,
        usage,
        file,
        mimeType,
      });
      return;
    } catch (error) {
      rethrowCommandError(error);
    }
  }
  const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
  await createRoomEmoticon(clientId, roomId, stateKey, shortcode, usage, bytes, mimeType);
}

export async function updateRoomEmoticon(
  clientId: string,
  roomId: string,
  stateKey: string,
  previousShortcode: string,
  shortcode: string,
  usage: EmoticonUsage,
  data?: number[] | null,
  mimeType?: string | null,
): Promise<void> {
  unwrap(
    await commands.updateRoomEmoticon(
      clientId,
      roomId,
      stateKey,
      previousShortcode,
      shortcode,
      usage,
      data ?? null,
      mimeType ?? null,
    ),
  );
}

export async function updateRoomEmoticonFile(
  clientId: string,
  roomId: string,
  stateKey: string,
  previousShortcode: string,
  shortcode: string,
  usage: EmoticonUsage,
  file: File,
): Promise<void> {
  const api = getElectronApi();
  const mimeType = file.type || "application/octet-stream";
  if (api?.uploadEmoticonFile) {
    try {
      await api.uploadEmoticonFile({
        ...takeUploadGrant(file),
        kind: "update-room-emoticon",
        clientId,
        roomId,
        stateKey,
        previousShortcode,
        shortcode,
        usage,
        file,
        mimeType,
      });
      return;
    } catch (error) {
      rethrowCommandError(error);
    }
  }
  const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
  await updateRoomEmoticon(
    clientId,
    roomId,
    stateKey,
    previousShortcode,
    shortcode,
    usage,
    bytes,
    mimeType,
  );
}

export async function deleteRoomEmoticon(
  clientId: string,
  roomId: string,
  stateKey: string,
  shortcode: string,
): Promise<void> {
  unwrap(await commands.deleteRoomEmoticon(clientId, roomId, stateKey, shortcode));
}

export async function upsertRoomEmoticonMetadata(
  clientId: string,
  roomId: string,
  metadata: TungstnEmojiMeta,
): Promise<void> {
  unwrap(await commands.upsertRoomEmoticonMetadata(clientId, roomId, metadata));
}

export async function deleteRoomEmoticonMetadata(
  clientId: string,
  roomId: string,
  emojiId: string,
): Promise<void> {
  unwrap(await commands.deleteRoomEmoticonMetadata(clientId, roomId, emojiId));
}

export async function upsertRoomEmoticonRepair(
  clientId: string,
  roomId: string,
  repair: TungstnEmojiRepair,
): Promise<void> {
  unwrap(await commands.upsertRoomEmoticonRepair(clientId, roomId, repair));
}

export async function deleteRoomEmoticonRepair(
  clientId: string,
  roomId: string,
  emojiId: string,
): Promise<void> {
  unwrap(await commands.deleteRoomEmoticonRepair(clientId, roomId, emojiId));
}

export async function requestRoomEmoticonRepair(
  clientId: string,
  roomId: string,
  emojiId: string,
): Promise<TungstnEmojiRepairRequest> {
  return unwrap(
    await commands.requestRoomEmoticonRepair(clientId, roomId, emojiId),
  );
}

export async function deleteRoomEmoticonRepairRequest(
  clientId: string,
  roomId: string,
  emojiId: string,
): Promise<void> {
  unwrap(
    await commands.deleteRoomEmoticonRepairRequest(clientId, roomId, emojiId),
  );
}

export async function synthesizeRoomMissingEmoticonSidecars(
  clientId: string,
  roomId: string,
): Promise<number> {
  return unwrap(
    await commands.synthesizeRoomMissingEmoticonSidecars(clientId, roomId),
  );
}

export async function publishRoomRepairLocation(
  clientId: string,
  roomId: string,
  emojiId: string,
  mxcUrl: string,
  mirrors: string[],
): Promise<void> {
  unwrap(
    await commands.publishRoomRepairLocation(
      clientId,
      roomId,
      emojiId,
      mxcUrl,
      mirrors,
    ),
  );
}

export async function relinkRoomEmoticonMetadata(
  clientId: string,
  roomId: string,
  emojiId: string,
  newImageKey: string,
): Promise<void> {
  unwrap(
    await commands.relinkRoomEmoticonMetadata(
      clientId,
      roomId,
      emojiId,
      newImageKey,
    ),
  );
}
