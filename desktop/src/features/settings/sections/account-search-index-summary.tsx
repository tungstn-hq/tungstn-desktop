import { Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { RoomSummary, SearchIndexJob, SearchIndexStatus } from "@/core/types";
import { Separator } from "@/components/ui/separator";
import { formatSearchJobState, getSearchIndexActivity, searchJobIsCancelable } from "./account-developer-settings-model";
import { SearchIndexRoomStats } from "./account-search-index-room-stats";

export function SearchIndexSummary({ status, rooms }: {
  status: SearchIndexStatus;
  rooms: RoomSummary[];
}) {
  const { t } = useTranslation();
  const activity = getSearchIndexActivity(status);
  const activityLabels = {
    indexing: t("settings.account.developer.searchIndex.activity.indexing", { defaultValue: "Indexing history" }),
    paused: t("settings.account.developer.searchIndex.activity.paused", { defaultValue: "History indexing paused" }),
    idle: t("settings.account.developer.searchIndex.activity.idle", { defaultValue: "No history indexing running" }),
  };
  const currentRoom = rooms.find((room) => room.room_id === status.currentRoomId);
  return (
    <div className="space-y-5">
      <div className="space-y-1">
        <p className="flex items-center gap-2 font-medium" role="status">
          {activity === "indexing" && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
          {activityLabels[activity]}
        </p>
        {activity === "indexing" && currentRoom && (
          <p className="text-sm text-muted-foreground">{currentRoom.display_name}</p>
        )}
        <p className="text-sm text-muted-foreground">
          {t("settings.account.developer.searchIndex.searchAvailable", {
            defaultValue: "You can search messages already indexed on this device.",
          })}
        </p>
      </div>
      <dl className="grid gap-4 sm:grid-cols-2">
        <div className="rounded-lg bg-muted/40 p-4">
          <dt className="text-sm font-medium">
            {t("settings.account.developer.searchIndex.searchableRooms", { defaultValue: "Rooms with searchable messages" })}
          </dt>
          <dd className="mt-2 text-2xl font-semibold tabular-nums">{status.indexedEncryptedRooms}</dd>
          <dd className="mt-2 text-sm text-muted-foreground">
            {t("settings.account.developer.searchIndex.searchableRoomsHint", {
              defaultValue: "A room counts once it has at least one indexed message. This is not a measure of complete room history.",
            })}
          </dd>
        </div>
        <div className="rounded-lg bg-muted/40 p-4">
          <dt className="text-sm font-medium">
            {t("settings.account.developer.searchIndex.waitingForDecryption", { defaultValue: "Messages waiting for decryption" })}
          </dt>
          <dd className="mt-2 text-2xl font-semibold tabular-nums">{status.deferredEvents}</dd>
          <dd className="mt-2 text-sm text-muted-foreground">
            {t("settings.account.developer.searchIndex.decryptionHint", {
              defaultValue: "Messages waiting for decryption are not searchable yet. Tungstn retries them automatically.",
            })}
          </dd>
        </div>
      </dl>
      {status.roomBreakdown?.length > 0 && <SearchIndexRoomStats rows={status.roomBreakdown} />}
      <p className="text-sm text-muted-foreground">
        {t("settings.account.developer.searchIndex.historyRange", {
          defaultValue: "Automatic indexing covers up to {{days}} days. Older messages already indexed stay searchable.",
          days: status.historyWindowDays,
        })}
      </p>
      {activity === "paused" && (
        <p className="text-sm text-muted-foreground">
          {t("settings.account.developer.searchIndex.pausedHint", {
            defaultValue: "Some room history has not been checked. Select a room below to continue indexing its history.",
          })}
        </p>
      )}
      {status.rebuildJob && <SearchIndexJobSummary job={status.rebuildJob} rooms={rooms} />}
    </div>
  );
}

function SearchIndexJobSummary({ job, rooms }: { job: SearchIndexJob; rooms: RoomSummary[] }) {
  const { t } = useTranslation();
  const active = searchJobIsCancelable(job.state);
  const total = Math.max(0, job.totalRooms);
  const processed = Math.min(total, Math.max(0, job.processedRooms));
  const scope = job.roomIds?.map((id) => rooms.find((room) => room.room_id === id)?.display_name ?? id).join(", ")
    || t("settings.account.developer.searchIndex.allEncryptedRooms", { defaultValue: "All encrypted rooms" });
  return (
    <section className="space-y-2">
      <Separator className="mb-4" />
      <h4 className="text-sm font-medium">
        {active
          ? t("settings.account.developer.searchIndex.currentJob", { defaultValue: "Current indexing job" })
          : t("settings.account.developer.searchIndex.lastJob", { defaultValue: "Last indexing job" })}
      </h4>
      <p className="text-sm">{formatSearchJobState(t, job.state)}</p>
      <p className="break-words text-sm text-muted-foreground">{scope}</p>
      <p className="text-sm">
        {t("settings.account.developer.searchIndex.jobRoomsProcessed", {
          defaultValue: "{{processed}} of {{total}} rooms processed in this job",
          processed,
          total,
        })}
      </p>
      {active && total > 0 && (
        <progress className="h-2 w-full accent-primary" value={processed} max={total}
          aria-label={t("settings.account.developer.searchIndex.jobProgress", { defaultValue: "Current job room progress" })} />
      )}
      <p className="text-sm text-muted-foreground">
        {t("settings.account.developer.searchIndex.jobCoverageHint", {
          defaultValue: "Job completion counts rooms processed. Searchable messages depend on available history and decryption.",
        })}
      </p>
    </section>
  );
}
