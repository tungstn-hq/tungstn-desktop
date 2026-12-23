import { useEffect, useMemo, useState } from "react";
import * as profileBridge from "@/core/bridge/profile";
import * as roomBridge from "@/core/bridge/rooms";
import type { EmoticonPack } from "@/core/types";
import {
  buildEffectiveEmoticonEntries,
  filterEffectiveEmojiEntries,
  useEmoticonPacksRevision,
  type EffectiveEmoticonEntry,
} from "./emoticons";

export interface UseCustomEmojiEntriesArgs {
  clientId?: string;
  roomId?: string | null;
  enabled?: boolean;
  refreshKey?: unknown;
}

export interface LoadedEmoticonPacks {
  roomPacks: EmoticonPack[];
  accountPacks: EmoticonPack[];
  emojiEntries: EffectiveEmoticonEntry[];
}

export function useEffectiveEmoticonPacks({
  clientId,
  roomId,
  enabled = true,
  refreshKey,
}: UseCustomEmojiEntriesArgs): LoadedEmoticonPacks {
  const [roomPacks, setRoomPacks] = useState<EmoticonPack[]>([]);
  const [accountPacks, setAccountPacks] = useState<EmoticonPack[]>([]);
  const emoticonRevision = useEmoticonPacksRevision();

  useEffect(() => {
    if (!enabled || !clientId) {
      setRoomPacks([]);
      setAccountPacks([]);
      return;
    }

    let cancelled = false;

    if (roomId) {
      void roomBridge.getRoomEmoticonState(clientId, roomId)
        .then((state) => {
          if (!cancelled) setRoomPacks(state.packs);
        })
        .catch(() => {
          if (!cancelled) setRoomPacks([]);
        });
    } else {
      setRoomPacks([]);
    }

    void profileBridge.getAccountEmoticonState(clientId)
      .then((state) => {
        if (!cancelled) {
          setAccountPacks([
            ...state.owned_packs,
            ...state.global_packs.map((entry) => entry.pack),
          ]);
        }
      })
      .catch(() => {
        if (!cancelled) setAccountPacks([]);
      });

    return () => {
      cancelled = true;
    };
  }, [clientId, enabled, roomId, refreshKey, emoticonRevision]);

  const emojiEntries = useMemo(
    () => filterEffectiveEmojiEntries(buildEffectiveEmoticonEntries(roomPacks, accountPacks)),
    [roomPacks, accountPacks],
  );

  return {
    roomPacks,
    accountPacks,
    emojiEntries,
  };
}
