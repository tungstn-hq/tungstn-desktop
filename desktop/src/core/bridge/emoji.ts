import { commands } from "../../generated/bindings";
import type { EmojiCacheStats, EmojiRepairRunResult } from "../types";
import { unwrap } from "./common";

export async function getEmojiCacheStats(): Promise<EmojiCacheStats> {
  return commands.getEmojiCacheStats();
}

export async function eagerlyEmojiCache(
  clientId: string,
  roomId: string,
): Promise<number> {
  return unwrap(await commands.eagerlyEmojiCache(clientId, roomId));
}

export async function runEmojiRepairWorker(
  clientId?: string | null,
): Promise<EmojiRepairRunResult> {
  return unwrap(await commands.runEmojiRepairWorker(clientId ?? null));
}

export async function recordRoomEmoticonFetchFailure(
  clientId: string,
  roomId: string,
  emojiId: string,
  url?: string | null,
): Promise<void> {
  unwrap(
    await commands.recordRoomEmoticonFetchFailure(
      clientId,
      roomId,
      emojiId,
      url ?? null,
    ),
  );
}

export async function recordRoomEmoticonValidated(
  clientId: string,
  roomId: string,
  emojiId: string,
  url?: string | null,
): Promise<void> {
  unwrap(
    await commands.recordRoomEmoticonValidated(
      clientId,
      roomId,
      emojiId,
      url ?? null,
    ),
  );
}
