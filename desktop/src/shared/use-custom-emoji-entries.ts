import { useEffect, useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import type { EmoticonPack, GlobalEmoticonPack } from "@/core/types";
import {
  buildScopedEmoticonEntries,
  filterEffectiveEmojiEntries,
  type EffectiveEmoticonEntry,
} from "./emoticons";
import {
  registerAccountEmoticonConsumer,
  registerRoomEmoticonConsumer,
  roomEmoticonKey,
  useEmoticonPacksStore,
} from "./emoticon-packs-store";

export interface UseCustomEmojiEntriesArgs {
  clientId?: string;
  roomId?: string | null;
  enabled?: boolean;
  refreshKey?: unknown;
  localOnly?: boolean;
}

export interface LoadedEmoticonPacks {
  roomPacks: EmoticonPack[];
  spacePacks: EmoticonPack[];
  accountPacks: EmoticonPack[];
  emojiEntries: EffectiveEmoticonEntry[];
}

const EMPTY_PACKS: EmoticonPack[] = [];
const EMPTY_GLOBAL_PACKS: GlobalEmoticonPack[] = [];
const EMPTY_SPACE_IDS: string[] = [];
const EMPTY_GLOBAL_PACK_GROUPS: GlobalEmoticonPack[][] = [];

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
  localOnly = true,
}: UseCustomEmojiEntriesArgs): LoadedEmoticonPacks {
  const activeClientId = enabled && clientId ? clientId : null;
  const activeRoomId = activeClientId && roomId ? roomId : null;
  const roomKey = activeClientId && activeRoomId
    ? roomEmoticonKey(activeClientId, activeRoomId)
    : null;

  const {
    roomPacks,
    parentSpaceIds,
    needsRoomFetch,
  } = useEmoticonPacksStore(
    useShallow((state) => {
      if (!roomKey) {
        return {
          roomPacks: EMPTY_PACKS,
          parentSpaceIds: EMPTY_SPACE_IDS,
          needsRoomFetch: false,
        };
      }
      const entry = state.roomEntries[roomKey];
      return {
        roomPacks: entry?.packs ?? EMPTY_PACKS,
        parentSpaceIds: entry?.parentSpaceIds ?? EMPTY_SPACE_IDS,
        needsRoomFetch: !entry || !entry.loaded || entry.stale,
      };
    }),
  );

  const parentSpacePackGroups = useEmoticonPacksStore(
    useShallow((state) => {
      if (!activeClientId || parentSpaceIds.length === 0) {
        return EMPTY_GLOBAL_PACK_GROUPS;
      }
      return parentSpaceIds.map(
        (spaceId) => state.spacePacksByKey[roomEmoticonKey(activeClientId, spaceId)] ?? EMPTY_GLOBAL_PACKS,
      );
    }),
  );

  const {
    ownedAccountPacks,
    globalAccountPacks,
    needsAccountFetch,
  } = useEmoticonPacksStore(
    useShallow((state) => {
      if (!activeClientId) {
        return {
          ownedAccountPacks: EMPTY_PACKS,
          globalAccountPacks: EMPTY_GLOBAL_PACKS,
          needsAccountFetch: false,
        };
      }
      const entry = state.accountEntries[activeClientId];
      return {
        ownedAccountPacks: entry?.ownedPacks ?? EMPTY_PACKS,
        globalAccountPacks: entry?.globalPacks ?? EMPTY_GLOBAL_PACKS,
        needsAccountFetch: !entry || !entry.loaded || entry.stale,
      };
    }),
  );

  const ensureRoomLoaded = useEmoticonPacksStore((state) => state.ensureRoomLoaded);
  const ensureAccountLoaded = useEmoticonPacksStore((state) => state.ensureAccountLoaded);

  useEffect(() => {
    if (!activeClientId) return;
    return registerAccountEmoticonConsumer(activeClientId);
  }, [activeClientId]);

  useEffect(() => {
    if (!activeClientId || !activeRoomId) return;
    return registerRoomEmoticonConsumer(activeClientId, activeRoomId);
  }, [activeClientId, activeRoomId]);

  useEffect(() => {
    if (!activeClientId || !activeRoomId || !needsRoomFetch) return;
    void ensureRoomLoaded(activeClientId, activeRoomId, { localOnly });
  }, [activeClientId, activeRoomId, ensureRoomLoaded, localOnly, needsRoomFetch]);

  useEffect(() => {
    if (!activeClientId || !needsAccountFetch) return;
    void ensureAccountLoaded(activeClientId);
  }, [activeClientId, ensureAccountLoaded, needsAccountFetch]);

  const previousRefreshRef = useRef<{ scope: string; key: unknown } | null>(null);
  useEffect(() => {
    if (!activeClientId) {
      previousRefreshRef.current = null;
      return;
    }
    const scope = `${activeClientId}\u0000${activeRoomId ?? ""}`;
    const prev = previousRefreshRef.current;
    previousRefreshRef.current = { scope, key: refreshKey };
    if (
      prev
      && prev.scope === scope
      && refreshKey !== undefined
      && !Object.is(prev.key, refreshKey)
    ) {
      if (activeRoomId) {
        void ensureRoomLoaded(activeClientId, activeRoomId, { localOnly, force: true });
      }
      void ensureAccountLoaded(activeClientId, { force: true });
    }
  }, [
    activeClientId,
    activeRoomId,
    ensureAccountLoaded,
    ensureRoomLoaded,
    localOnly,
    refreshKey,
  ]);

  const { spacePacks, spacePackRoomIds, accountPacks, accountPackRoomIds } = useMemo(() => {
    const dedupedSpaceEntries = dedupeGlobalPacks(parentSpacePackGroups.flat());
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
  }, [parentSpacePackGroups, ownedAccountPacks, globalAccountPacks]);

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
