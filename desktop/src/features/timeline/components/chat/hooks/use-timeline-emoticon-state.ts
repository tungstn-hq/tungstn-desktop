import { useMemo } from "react";
import { useEffectiveEmoticonPacks } from "@/shared/use-custom-emoji-entries";
import { buildEffectiveRoomEmoticonState } from "../../emoticons/room-emoticon-utils";
import { buildEffectiveRoomEmoticonRenderMap } from "../../emoticons/emoticon-rendering";

interface UseTimelineEmoticonStateArgs {
  clientId: string;
  roomId: string;
  refreshKey?: unknown;
}

export function useTimelineEmoticonState({
  clientId,
  roomId,
  refreshKey,
}: UseTimelineEmoticonStateArgs) {
  const { roomPacks, spacePacks, accountPacks } = useEffectiveEmoticonPacks({
    clientId,
    roomId,
    refreshKey,
    localOnly: true,
  });

  const effectiveEmoticons = useMemo(
    () => buildEffectiveRoomEmoticonState(roomPacks, accountPacks, spacePacks),
    [roomPacks, spacePacks, accountPacks],
  );

  const renderEmoticonMap = useMemo(
    () => buildEffectiveRoomEmoticonRenderMap(roomPacks, accountPacks, spacePacks),
    [roomPacks, spacePacks, accountPacks],
  );

  return {
    effectiveEmoticons,
    renderEmoticonMap,
  };
}
