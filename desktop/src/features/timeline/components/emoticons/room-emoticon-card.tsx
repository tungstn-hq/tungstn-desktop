import { BellRing } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import * as roomBridge from "@/core/bridge/rooms";
import type {
  Emoticon,
  EmoticonPack,
  TungstnEmojiRepairRequest,
} from "@/core/types";
import type { EmoticonTargetRoom } from "./room-emoticons-settings-state";
import { EmoticonItemCard } from "@/shared/emoticon-item-card";
import { scopedMediaUrl } from "@/shared/media-thumbnail-cache-url";
import {
  describeRoomEmoticonHealth,
  deriveRoomEmoticonHealth,
  roomEmoticonHealthLabel,
  selectPreferredEmoticonUrl,
} from "./room-emoticon-utils";
import { TrackedRoomEmoticonImage } from "./tracked-room-emoticon-image";

interface RoomEmoticonCardActions {
  busyKey: string | null;
  setBusyKey: (value: string | null) => void;
  onChanged: () => Promise<void>;
  onError: (value: string | null) => void;
}

interface RoomEmoticonRepairState {
  canRepair: boolean;
  repairRequest: TungstnEmojiRepairRequest | null;
  isOrphaned: boolean;
  onRequestRepair: (emojiId: string) => Promise<void>;
  onClearRepairRequest: (emojiId: string) => Promise<void>;
}

interface RoomEmoticonCardProps {
  room: EmoticonTargetRoom;
  pack: EmoticonPack;
  existingShortcodes: ReadonlySet<string>;
  emoticon: Emoticon;
  editable: boolean;
  actions: RoomEmoticonCardActions;
  repair: RoomEmoticonRepairState;
}

function healthBadgeClassName(health: ReturnType<typeof deriveRoomEmoticonHealth>): string {
  switch (health) {
    case "RepairRequested":
      return "border-warning/30 bg-warning/10 text-warning";
    case "Stale":
    case "Orphaned":
      return "border-destructive/30 bg-destructive/10 text-destructive";
    case "MissingMetadata":
    case "AtRisk":
      return "border-warning/30 bg-warning/10 text-foreground";
    case "Cached":
      return "border-primary/30 bg-primary/10 text-primary";
    case "Healthy":
      return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400";
  }
}

export function RoomEmoticonCard({
  room,
  pack,
  existingShortcodes,
  editable,
  actions,
  repair,
  emoticon,
}: RoomEmoticonCardProps) {
  const { t } = useTranslation();
  const { busyKey, setBusyKey, onChanged, onError } = actions;
  const { canRepair, repairRequest, isOrphaned, onRequestRepair, onClearRepairRequest } = repair;
  const { shortcode, display_name: displayName, usage, emoji_id: emojiId } = emoticon;
  const previewUrl = selectPreferredEmoticonUrl(emoticon);
  const resolvedPreviewUrl = previewUrl ? scopedMediaUrl(room.client_id, previewUrl) : null;

  const health = deriveRoomEmoticonHealth({
    emoticon,
    diagnostics: null,
    hasActiveRepairRequest: repairRequest !== null,
    isOrphaned,
  });
  const healthDescription = describeRoomEmoticonHealth(health, emoticon, t);

  const repairFooter = canRepair && emojiId ? (
    <RoomEmoticonRepairFooter
      emojiId={emojiId}
      repairRequest={repairRequest}
      busyKey={busyKey}
      onRequestRepair={onRequestRepair}
      onClearRepairRequest={onClearRepairRequest}
    />
  ) : null;

  return (
    <EmoticonItemCard
      packStateKey={pack.state_key}
      packName={pack.name}
      shortcode={shortcode}
      displayName={displayName}
      usage={usage}
      usageTitle={healthDescription}
      imageSrc={resolvedPreviewUrl}
      existingShortcodes={existingShortcodes}
      editable={editable}
      busyKey={busyKey}
      setBusyKey={setBusyKey}
      onChanged={onChanged}
      onError={onError}
      onUpdate={async ({ nextShortcode, file }) => {
        if (file) {
          await roomBridge.updateRoomEmoticonFile(
            room.client_id,
            room.room_id,
            pack.state_key,
            shortcode,
            nextShortcode,
            pack.usage,
            file,
          );
          return;
        }
        await roomBridge.updateRoomEmoticon(
          room.client_id,
          room.room_id,
          pack.state_key,
          shortcode,
          nextShortcode,
          pack.usage,
          undefined,
          undefined,
        );
      }}
      onDelete={async () => {
        await roomBridge.deleteRoomEmoticon(room.client_id, room.room_id, pack.state_key, shortcode);
      }}
      renderImage={(
        <TrackedRoomEmoticonImage
          clientId={room.client_id}
          roomId={room.room_id}
          emojiId={emojiId}
          src={previewUrl}
          alt={displayName ?? shortcode}
          hasLocalVerifiedCopy={emoticon.has_local_verified_copy}
          hasActiveRepairRequest={repairRequest !== null}
          className="h-full w-full object-contain p-1"
        />
      )}
      metaBadge={(
        <span
          title={healthDescription}
          className={`inline-flex shrink-0 rounded-full border px-1.5 py-0.25 text-[11px] font-medium ${healthBadgeClassName(health)}`}
        >
          {roomEmoticonHealthLabel(health, t)}
        </span>
      )}
      footer={repairFooter}
    />
  );
}

interface RoomEmoticonRepairFooterProps {
  emojiId: string;
  repairRequest: TungstnEmojiRepairRequest | null;
  busyKey: string | null;
  onRequestRepair: (emojiId: string) => Promise<void>;
  onClearRepairRequest: (emojiId: string) => Promise<void>;
}

function RoomEmoticonRepairFooter({
  emojiId,
  repairRequest,
  busyKey,
  onRequestRepair,
  onClearRepairRequest,
}: RoomEmoticonRepairFooterProps) {
  const { t } = useTranslation();

  return (
    <div className="mt-3 space-y-2">
      {repairRequest && (
        <div className="rounded-lg border border-warning/20 bg-warning/8 px-3 py-2">
          <div className="flex items-start gap-2">
            <BellRing className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
            <div className="min-w-0 flex-1">
              <div className="text-xs font-medium text-foreground">
                {t("roomEmoticons.repairRequest.title", { defaultValue: "Repair requested" })}
              </div>
              <div className="text-xs text-muted-foreground">
                {t("roomEmoticons.repairRequest.compactRequestedBy", {
                  userId: repairRequest.requested_by,
                  attempts: repairRequest.attempts,
                  defaultValue: "{{userId}} · attempt {{attempts}}",
                })}
              </div>
              {repairRequest.claimed_by && repairRequest.claimed_until ? (
                <div className="text-xs text-muted-foreground">
                  {t("roomEmoticons.repairRequest.claimedBy", {
                    userId: repairRequest.claimed_by,
                    time: new Date(repairRequest.claimed_until).toLocaleTimeString(),
                    defaultValue: "Claimed by {{userId}} until {{time}}",
                  })}
                </div>
              ) : null}
              {repairRequest.last_error ? (
                <div className="text-xs text-destructive">{repairRequest.last_error}</div>
              ) : null}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => { void onClearRepairRequest(emojiId); }}
              disabled={busyKey === `clear-repair-request:${emojiId}`}
              className="border-warning/30"
            >
              {busyKey === `clear-repair-request:${emojiId}`
                ? t("roomEmoticons.actions.clearing", { defaultValue: "Clearing…" })
                : t("common.actions.clear", { defaultValue: "Clear" })}
            </Button>
          </div>
        </div>
      )}
      {!repairRequest && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => { void onRequestRepair(emojiId); }}
          disabled={busyKey === `request-repair:${emojiId}`}
          className="border-warning/30 bg-warning/8"
        >
          <BellRing className="h-3.5 w-3.5 text-warning" />
          {busyKey === `request-repair:${emojiId}`
            ? t("roomEmoticons.actions.requesting", { defaultValue: "Requesting…" })
            : t("roomEmoticons.actions.requestRepair", { defaultValue: "Request Repair" })}
        </Button>
      )}
    </div>
  );
}
