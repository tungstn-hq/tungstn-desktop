import { useState } from "react";
import { AlertTriangle, BellRing, ChevronDown, Link, Wrench } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import type { TungstnEmojiMeta, TungstnEmojiRepairRequest } from "@/core/types";
import { cn } from "@/lib/utils";
import {
  ROOM_EMOTICON_HEALTH_ORDER,
  roomEmoticonHealthLabel,
} from "./room-emoticon-utils";
import type { RoomEmoticonDiagnosticsState } from "./room-emoticons-settings-state";

interface RoomEmoticonsOverviewProps {
  diagnostics: RoomEmoticonDiagnosticsState;
  scope?: "room" | "space";
}

export function RoomEmoticonsOverview({ diagnostics, scope = "room" }: RoomEmoticonsOverviewProps) {
  const { t } = useTranslation();
  const isSpace = scope === "space";

  const totalHealthCount = diagnostics.hasPacks
    ? ROOM_EMOTICON_HEALTH_ORDER.reduce((sum, health) => sum + (diagnostics.healthSummary[health] ?? 0), 0)
    : 0;
  const hasContent = diagnostics.missingSidecarCount > 0
    || diagnostics.orphanedMeta.length > 0
    || diagnostics.repairRequests.length > 0
    || totalHealthCount > 0
    || diagnostics.canRepairWithoutEdit;

  if (!hasContent) return null;

  return (
    <div className="space-y-3">
      <MissingSidecarWarning diagnostics={diagnostics} scope={scope} />
      <OrphanedMetadataWarning diagnostics={diagnostics} scope={scope} />
      <RepairRequestsWarning diagnostics={diagnostics} />
      <EmoticonHealthSummary diagnostics={diagnostics} />
      {diagnostics.canRepairWithoutEdit && (
        <p className="text-xs text-muted-foreground">
          {isSpace
            ? t("spaceSettings.emoticons.repairAuthority", {
                defaultValue: "You have repair authority in this space — you can publish verified emoji locations without full edit access.",
              })
            : t("roomEmoticons.repairAuthority", {
                defaultValue: "You have repair authority in this room — you can publish verified emoji locations without full edit access.",
              })}
        </p>
      )}
    </div>
  );
}

function MissingSidecarWarning({ diagnostics, scope = "room" }: RoomEmoticonsOverviewProps) {
  const { t } = useTranslation();
  if (diagnostics.missingSidecarCount === 0) return null;
  const isSpace = scope === "space";

  return (
    <div className="flex items-center gap-3 rounded-xl border border-warning/25 bg-warning/8 px-4 py-3 text-sm">
      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-warning/12">
        <AlertTriangle className="h-4 w-4 text-warning" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="font-medium text-foreground">
          {isSpace
            ? t("spaceSettings.emoticons.warnings.missingMetadata.title", {
                count: diagnostics.missingSidecarCount,
                defaultValue_one: "{{count}} space emoji needs repair information.",
                defaultValue: "{{count}} space emoji need repair information.",
              })
            : t("roomEmoticons.warnings.missingMetadata.title", {
                count: diagnostics.missingSidecarCount,
                defaultValue_one: "{{count}} room emoji needs repair information.",
                defaultValue: "{{count}} room emoji need repair information.",
              })}
        </p>
        <p className="text-xs text-muted-foreground">
          {isSpace
            ? t("spaceSettings.emoticons.warnings.missingMetadata.description", {
                defaultValue: "Tungstn can create a repair record for each of these emoji using the space’s current packs.",
              })
            : t("roomEmoticons.warnings.missingMetadata.description", {
                defaultValue: "Tungstn can create a repair record for each of these emoji using the room’s current packs.",
              })}
        </p>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => { void diagnostics.synthesizeMissingSidecars(); }}
        disabled={diagnostics.busyKey === "synthesize-sidecars"}
        className="shrink-0 border-warning/30 bg-background/70"
      >
        <Wrench className="h-3.5 w-3.5" />
        {diagnostics.busyKey === "synthesize-sidecars"
          ? t("roomEmoticons.actions.synthesizing", { defaultValue: "Creating repair information…" })
          : t("roomEmoticons.actions.synthesizeMetadata", { defaultValue: "Create repair information" })}
      </Button>
    </div>
  );
}

function OrphanedMetadataWarning({ diagnostics, scope = "room" }: RoomEmoticonsOverviewProps) {
  const { t } = useTranslation();
  if (diagnostics.orphanedMeta.length === 0) return null;
  const isSpace = scope === "space";

  return (
    <div className="space-y-3 rounded-xl border border-warning/25 bg-warning/8 px-4 py-3 text-sm">
      <div className="flex items-start gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-warning/12">
          <Link className="h-4 w-4 text-warning" />
        </div>
        <div className="min-w-0">
          <p className="font-medium text-foreground">
            {isSpace
              ? t("spaceSettings.emoticons.warnings.orphanedMetadata.title", {
                  count: diagnostics.orphanedMeta.length,
                  defaultValue_one: "{{count}} repair record no longer matches an emoji in this space.",
                  defaultValue: "{{count}} repair records no longer match an emoji in this space.",
                })
              : t("roomEmoticons.warnings.orphanedMetadata.title", {
                  count: diagnostics.orphanedMeta.length,
                  defaultValue_one: "{{count}} repair record no longer matches an emoji in this room.",
                  defaultValue: "{{count}} repair records no longer match an emoji in this room.",
                })}
          </p>
          <p className="text-xs text-muted-foreground">
            {t("roomEmoticons.warnings.orphanedMetadata.description", {
              defaultValue: "Match each repair record to its emoji so Tungstn can find the image again.",
            })}
          </p>
        </div>
      </div>
      {diagnostics.orphanedMeta.map((meta) => (
        <OrphanRelinkRow
          key={meta.emoji_id}
          meta={meta}
          busy={diagnostics.busyKey === `relink-${meta.emoji_id}`}
          onRelink={(target, key) => { void diagnostics.relinkOrphan(target, key); }}
        />
      ))}
    </div>
  );
}

function RepairRequestsWarning({ diagnostics }: RoomEmoticonsOverviewProps) {
  const { t } = useTranslation();
  if (diagnostics.repairRequests.length === 0) return null;

  return (
    <div className="space-y-3 rounded-xl border border-warning/25 bg-warning/8 px-4 py-3 text-sm">
      <div className="flex items-start gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-warning/12">
          <BellRing className="h-4 w-4 text-warning" />
        </div>
        <div className="min-w-0">
          <p className="font-medium text-foreground">
            {t("roomEmoticons.warnings.activeRepair.title", {
              count: diagnostics.repairRequests.length,
              defaultValue: "{{count}} active emoji repair requests.",
            })}
          </p>
          <p className="text-xs text-muted-foreground">
            {t("roomEmoticons.warnings.activeRepair.description", {
              defaultValue: "Only one request can be open per emoji identity. Requests auto-clear when a new repair location is published.",
            })}
          </p>
        </div>
      </div>
      <div className="space-y-2">
        {diagnostics.repairRequests
          .slice()
          .sort((left, right) => right.requested_at - left.requested_at)
          .map((request) => (
            <RepairRequestRow
              key={request.emoji_id}
              request={request}
              busy={diagnostics.busyKey === `clear-repair-request:${request.emoji_id}`}
              onClear={(emojiId) => { void diagnostics.clearRepairRequest(emojiId); }}
            />
          ))}
      </div>
    </div>
  );
}

function EmoticonHealthSummary({ diagnostics }: RoomEmoticonsOverviewProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  if (!diagnostics.hasPacks) return null;

  const activeEntries = ROOM_EMOTICON_HEALTH_ORDER.filter(
    (health) => (diagnostics.healthSummary[health] ?? 0) > 0,
  );
  const totalCount = ROOM_EMOTICON_HEALTH_ORDER.reduce(
    (sum, health) => sum + (diagnostics.healthSummary[health] ?? 0),
    0,
  );
  const issueCount = (diagnostics.healthSummary.RepairRequested ?? 0)
    + (diagnostics.healthSummary.Stale ?? 0)
    + (diagnostics.healthSummary.Orphaned ?? 0)
    + (diagnostics.healthSummary.MissingMetadata ?? 0);

  if (totalCount === 0) return null;

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div className="overflow-hidden rounded-xl border border-border/70 bg-card">
        <CollapsibleTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            className="flex h-auto w-full items-center justify-between gap-3 rounded-xl px-4 py-2.5 text-left"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-foreground">
                {t("roomEmoticons.health.title", { defaultValue: "Emoji health" })}
              </span>
              <span className="text-xs text-muted-foreground">
                {issueCount > 0
                  ? t("roomEmoticons.health.summaryIssues", {
                    defaultValue: "{{issues}} of {{total}} need attention",
                    issues: issueCount,
                    total: totalCount,
                  })
                  : t("roomEmoticons.health.summaryOk", {
                    defaultValue: "{{total}} emoji tracked",
                    total: totalCount,
                  })}
              </span>
            </div>
            <ChevronDown
              aria-hidden="true"
              className={cn("h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-150", open && "rotate-180")}
            />
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="border-t border-border/60 px-4 py-3">
          <div className="flex flex-wrap gap-2">
            {(activeEntries.length > 0 ? activeEntries : ROOM_EMOTICON_HEALTH_ORDER).map((health) => (
              <div
                key={health}
                className="rounded-full border border-border bg-background px-3 py-1 text-xs text-muted-foreground"
              >
                <span className="font-medium text-foreground">{diagnostics.healthSummary[health]}</span>{" "}
                {roomEmoticonHealthLabel(health, t)}
              </div>
            ))}
          </div>
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
}

interface RepairRequestRowProps {
  request: TungstnEmojiRepairRequest;
  busy: boolean;
  onClear: (emojiId: string) => void;
}

function RepairRequestRow({ request, busy, onClear }: RepairRequestRowProps) {
  const { t } = useTranslation();

  return (
    <div className="flex items-center gap-3 rounded-lg border border-warning/15 bg-background/70 px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium text-foreground">{request.emoji_id}</div>
        <div className="text-xs text-muted-foreground">
          {t("roomEmoticons.repairRequest.requestedBy", {
            userId: request.requested_by,
            attempts: request.attempts,
            defaultValue: "Requested by {{userId}} · attempt {{attempts}}",
          })}
        </div>
        {request.claimed_by && request.claimed_until ? (
          <div className="text-xs text-muted-foreground">
            {t("roomEmoticons.repairRequest.claimedBy", {
              userId: request.claimed_by,
              time: new Date(request.claimed_until).toLocaleTimeString(),
              defaultValue: "Claimed by {{userId}} until {{time}}",
            })}
          </div>
        ) : null}
        {request.last_error ? (
          <div className="text-xs text-destructive">{request.last_error}</div>
        ) : null}
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => onClear(request.emoji_id)}
        disabled={busy}
        className="shrink-0 border-warning/30 bg-background"
      >
        {busy
          ? t("roomEmoticons.actions.clearing", { defaultValue: "Clearing…" })
          : t("common.actions.clear", { defaultValue: "Clear" })}
      </Button>
    </div>
  );
}

interface OrphanRelinkRowProps {
  meta: TungstnEmojiMeta;
  busy: boolean;
  onRelink: (meta: TungstnEmojiMeta, newImageKey: string) => void;
}

function OrphanRelinkRow({ meta, busy, onRelink }: OrphanRelinkRowProps) {
  const { t } = useTranslation();
  const [newKey, setNewKey] = useState(meta.pack_ref.image_key);

  return (
    <div className="flex items-center gap-2 rounded-lg border border-warning/15 bg-background/70 px-3 py-2">
      <span className="shrink-0 font-mono text-xs text-foreground">{meta.emoji_id}</span>
      <span className="shrink-0 text-xs text-muted-foreground">→</span>
      <Input
        type="text"
        value={newKey}
        onChange={(event) => setNewKey(event.target.value)}
        className="h-8 min-w-0 flex-1 text-xs"
        aria-label={t("roomEmoticons.relink.shortcodeLabel", {
          defaultValue: "Emoji shortcode for repair record {{recordId}}",
          recordId: meta.emoji_id,
        })}
        placeholder={t("roomEmoticons.placeholders.newImageKey", { defaultValue: "Emoji shortcode" })}
      />
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => onRelink(meta, newKey.trim())}
        disabled={busy || !newKey.trim() || newKey.trim() === meta.pack_ref.image_key}
        className="shrink-0 border-warning/30 bg-background"
      >
        <Link className="h-3 w-3" />
        {busy
          ? t("roomEmoticons.actions.relinking", { defaultValue: "Matching…" })
          : t("roomEmoticons.actions.relink", { defaultValue: "Match emoji" })}
      </Button>
    </div>
  );
}
