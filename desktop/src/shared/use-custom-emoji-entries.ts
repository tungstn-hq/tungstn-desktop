import { useEffect, useMemo, useRef, useState } from "react";
import * as profileBridge from "@/core/bridge/profile";
import * as roomBridge from "@/core/bridge/rooms";
import type { EmoticonPack, GlobalEmoticonPack } from "@/core/types";
import {
  buildScopedEmoticonEntries,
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
  spacePacks: EmoticonPack[];
  accountPacks: EmoticonPack[];
  emojiEntries: EffectiveEmoticonEntry[];
}

interface FetchScopeState {
  key: string;
  active: boolean;
  roomInFlight: boolean;
  roomDirty: boolean;
  accountInFlight: boolean;
  accountDirty: boolean;
}

function globalPackDedupeKey(entry: GlobalEmoticonPack): string {
  return `${entry.room_id}\u0000${entry.pack_state_key || entry.pack.state_key}`;
}

function dedupeGlobalPacks(
  entries: readonly GlobalEmoticonPack[],
  excludeKeys?: ReadonlySet<string>,
): GlobalEmoticonPack[] {
  const seen = new Set<string>(excludeKeys);
  const result: GlobalEmoticonPack[] = [];
  for (const entry of entries) {
    const key = globalPackDedupeKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(entry);
  }
  return result;
}

export function useEffectiveEmoticonPacks({
  clientId,
  roomId,
  enabled = true,
  refreshKey,
}: UseCustomEmojiEntriesArgs): LoadedEmoticonPacks {
  const [roomPacks, setRoomPacks] = useState<EmoticonPack[]>([]);
  const [parentSpacePacks, setParentSpacePacks] = useState<GlobalEmoticonPack[]>([]);
  const [ownedAccountPacks, setOwnedAccountPacks] = useState<EmoticonPack[]>([]);
  const [globalAccountPacks, setGlobalAccountPacks] = useState<GlobalEmoticonPack[]>([]);
  const emoticonRevision = useEmoticonPacksRevision();
  const fetchScopeRef = useRef<FetchScopeState | null>(null);
  const scopeKey = enabled && clientId ? `${clientId}\u0000${roomId ?? ""}` : "";

  useEffect(() => {
    if (!enabled || !clientId) {
      if (fetchScopeRef.current) fetchScopeRef.current.active = false;
      fetchScopeRef.current = null;
      setRoomPacks([]);
      setParentSpacePacks([]);
      setOwnedAccountPacks([]);
      setGlobalAccountPacks([]);
      return;
    }

    if (fetchScopeRef.current && fetchScopeRef.current.key !== scopeKey) {
      fetchScopeRef.current.active = false;
      fetchScopeRef.current = null;
    }
    if (!fetchScopeRef.current) {
      fetchScopeRef.current = {
        key: scopeKey,
        active: true,
        roomInFlight: false,
        roomDirty: false,
        accountInFlight: false,
        accountDirty: false,
      };
    }

    const scope = fetchScopeRef.current;

    const loadRoomPacks = () => {
      if (!roomId) {
        setRoomPacks([]);
        setParentSpacePacks([]);
        return;
      }
      if (scope.roomInFlight) {
        scope.roomDirty = true;
        return;
      }
      scope.roomInFlight = true;
      scope.roomDirty = false;
      void roomBridge.getRoomEmoticonState(clientId, roomId)
        .then((state) => {
          if (!scope.active) return;
          setRoomPacks(state.packs);
          setParentSpacePacks(state.parent_space_packs ?? []);
        })
        .catch(() => {
          if (!scope.active) return;
          setRoomPacks([]);
          setParentSpacePacks([]);
        })
        .finally(() => {
          scope.roomInFlight = false;
          if (scope.active && scope.roomDirty) {
            loadRoomPacks();
          }
        });
    };

    const loadAccountPacks = () => {
      if (scope.accountInFlight) {
        scope.accountDirty = true;
        return;
      }
      scope.accountInFlight = true;
      scope.accountDirty = false;
      void profileBridge.getAccountEmoticonState(clientId)
        .then((state) => {
          if (!scope.active) return;
          setOwnedAccountPacks(state.owned_packs);
          setGlobalAccountPacks(state.global_packs);
        })
        .catch(() => {
          if (!scope.active) return;
          setOwnedAccountPacks([]);
          setGlobalAccountPacks([]);
        })
        .finally(() => {
          scope.accountInFlight = false;
          if (scope.active && scope.accountDirty) {
            loadAccountPacks();
          }
        });
    };

    loadRoomPacks();
    loadAccountPacks();
  }, [clientId, enabled, roomId, scopeKey, refreshKey, emoticonRevision]);

  useEffect(() => () => {
    if (fetchScopeRef.current) {
      fetchScopeRef.current.active = false;
      fetchScopeRef.current = null;
    }
  }, [scopeKey]);

  const { spacePacks, spacePackRoomIds, accountPacks, accountPackRoomIds } = useMemo(() => {
    const dedupedSpaceEntries = dedupeGlobalPacks(parentSpacePacks);
    const spacePackKeys = new Set(dedupedSpaceEntries.map(globalPackDedupeKey));
    const dedupedGlobalEntries = dedupeGlobalPacks(globalAccountPacks, spacePackKeys);
    return {
      spacePacks: dedupedSpaceEntries.map((entry) => entry.pack),
      spacePackRoomIds: dedupedSpaceEntries.map((entry) => entry.room_id),
      accountPacks: [
        ...ownedAccountPacks,
        ...dedupedGlobalEntries.map((entry) => entry.pack),
      ],
      accountPackRoomIds: [
        ...ownedAccountPacks.map(() => undefined),
        ...dedupedGlobalEntries.map((entry) => entry.room_id),
      ],
    };
  }, [parentSpacePacks, ownedAccountPacks, globalAccountPacks]);

  const emojiEntries = useMemo(
    () => filterEffectiveEmojiEntries(
      buildScopedEmoticonEntries({
        roomPacks,
        spacePacks,
        accountPacks,
        spacePackRoomIds,
        accountPackRoomIds,
      }),
    ),
    [roomPacks, spacePacks, accountPacks, spacePackRoomIds, accountPackRoomIds],
  );

  return {
    roomPacks,
    spacePacks,
    accountPacks,
    emojiEntries,
  };
}
