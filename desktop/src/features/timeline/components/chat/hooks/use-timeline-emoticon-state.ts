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
  const { roomPacks, accountPacks } = useEffectiveEmoticonPacks({
    clientId,
    roomId,
    refreshKey,
  });

  const effectiveEmoticons = useMemo(
    () => buildEffectiveRoomEmoticonState(roomPacks, accountPacks),
    [roomPacks, accountPacks],
  );

  const renderEmoticonMap = useMemo(
    () => buildEffectiveRoomEmoticonRenderMap(roomPacks, accountPacks),
    [roomPacks, accountPacks],
  );

  return {
    effectiveEmoticons,
    renderEmoticonMap,
  };
}
