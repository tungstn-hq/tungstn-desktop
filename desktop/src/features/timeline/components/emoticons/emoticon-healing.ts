import * as emojiBridge from "@/core/bridge/emoji";
import * as preferenceBridge from "@/core/bridge/preferences";
import * as roomBridge from "@/core/bridge/rooms";
import { preferenceKeys } from "@/core/preferences/preference-keys";

interface TrackRoomEmoticonArgs {
  clientId: string | null | undefined;
  roomId: string | null | undefined;
  emojiId: string | null | undefined;
  url: string | null | undefined;
}

interface HandleRoomEmoticonFailureArgs extends TrackRoomEmoticonArgs {
  hasLocalVerifiedCopy?: boolean;
  hasActiveRepairRequest?: boolean;
}

export function trackRoomEmoticonValidation({
  clientId,
  roomId,
  emojiId,
  url,
}: TrackRoomEmoticonArgs): void {
  if (!clientId || !roomId || !emojiId) return;
  void emojiBridge.recordRoomEmoticonValidated(clientId, roomId, emojiId, url ?? null);
}

export function trackRoomEmoticonFailure({
  clientId,
  roomId,
  emojiId,
  url,
  hasLocalVerifiedCopy = false,
  hasActiveRepairRequest = false,
}: HandleRoomEmoticonFailureArgs): void {
  if (!clientId || !roomId || !emojiId) return;

  void emojiBridge.recordRoomEmoticonFetchFailure(clientId, roomId, emojiId, url ?? null);
  if (hasLocalVerifiedCopy || hasActiveRepairRequest) return;

  void roomBridge
    .requestRoomEmoticonRepair(clientId, roomId, emojiId)
    .then(async () => {
      const repairParticipation = await preferenceBridge.getPreference(
        preferenceKeys.accountRepairParticipation(clientId),
      );
      if (repairParticipation === true) {
        await emojiBridge.runEmojiRepairWorker(clientId);
      }
    })
    .catch(() => undefined);
}
