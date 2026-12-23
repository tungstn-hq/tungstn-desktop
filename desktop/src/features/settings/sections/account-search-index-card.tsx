import { ChevronDown, History, Loader2, RefreshCw, RotateCcw, Square } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { RoomSummary, SearchIndexStatus } from "@/core/types";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { SettingsCard } from "@/features/settings/components/settings-card";
import { settings } from "@/features/settings/model/settings-registry";
import { formatTimestamp, searchJobIsCancelable } from "./account-developer-settings-model";
import { SearchIndexSummary } from "./account-search-index-summary";

export function SearchIndexDiagnosticsCard({
  selectedClientId, searchStatus, searchStatusLoading, searchStatusError,
  searchStatusEmptyLabel, searchJobAction, rooms, onRefresh, onRebuild, onCancel, onIndexOlder,
}: {
  selectedClientId: string;
  searchStatus: SearchIndexStatus | null;
  searchStatusLoading: boolean;
  searchStatusError: string | null;
  searchStatusEmptyLabel: string;
  searchJobAction: "rebuild" | "older" | "cancel" | null;
  rooms: RoomSummary[];
  onRefresh: () => void;
  onRebuild: () => void;
  onCancel: () => void;
  onIndexOlder: (roomId: string) => void;
}) {
  const { t } = useTranslation();
  const searchJob = searchStatus?.rebuildJob;
  const activeJob = searchJobIsCancelable(searchJob?.state);
  const controlsDisabled = !selectedClientId || searchJobAction !== null || activeJob;
  const [selectedRoom, setSelectedRoom] = useState("");
  const roomId = rooms.some((room) => room.room_id === selectedRoom) ? selectedRoom : "";
  return (
    <SettingsCard setting={settings.account.searchIndexDiagnostics}
      description={t("settings.account.developer.searchIndex.overviewDescription", {
        defaultValue: "Searchable encrypted messages on this device, for the active account.",
      })}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="break-all text-sm text-muted-foreground">{selectedClientId}</span>
        <Button variant="outline" onClick={onRefresh} disabled={!selectedClientId || searchStatusLoading}>
          <RefreshCw className={`h-4 w-4${searchStatusLoading ? " animate-spin" : ""}`} aria-hidden="true" />
          {t("common.actions.refresh", { defaultValue: "Refresh" })}
        </Button>
      </div>
      {searchStatusError && (
        <div role="alert" className="rounded-lg bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {searchStatusError}
        </div>
      )}
      {searchStatus
        ? <SearchIndexSummary status={searchStatus} rooms={rooms} />
        : <p className="text-sm text-muted-foreground">{searchStatusEmptyLabel}</p>}

      <Separator />
      <div className="space-y-3">
        <h4 className="text-sm font-medium">
          {t("settings.account.developer.searchIndex.olderHistory", { defaultValue: "Older messages" })}
        </h4>
        <p className="text-sm text-muted-foreground">
          {t("settings.account.developer.searchIndex.olderHistoryHint", {
            defaultValue: "Choose one room to index further back. You can cancel the job at any time.",
          })}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Select value={roomId} onValueChange={setSelectedRoom} disabled={controlsDisabled}>
            <SelectTrigger className="w-64" aria-label={t("settings.account.developer.searchIndex.chooseRoom", { defaultValue: "Choose an encrypted room" })}>
              <SelectValue placeholder={t("settings.account.developer.searchIndex.chooseRoom", { defaultValue: "Choose an encrypted room" })} />
            </SelectTrigger>
            <SelectContent>
              {rooms.map((room) => <SelectItem key={room.room_id} value={room.room_id}>{room.display_name}</SelectItem>)}
            </SelectContent>
          </Select>
          <Button variant="outline" onClick={() => onIndexOlder(roomId)} disabled={!roomId || controlsDisabled}>
            {searchJobAction === "older"
              ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              : <History className="h-4 w-4" aria-hidden="true" />}
            {t("settings.account.developer.searchIndex.indexOlder", { defaultValue: "Index older messages" })}
          </Button>
          {activeJob && (
            <Button variant="destructive-outline" onClick={onCancel} disabled={!selectedClientId || searchJobAction !== null}>
              <Square className="h-4 w-4" aria-hidden="true" />
              {t("settings.account.developer.searchIndex.cancel", { defaultValue: "Cancel job" })}
            </Button>
          )}
        </div>
      </div>

      <Separator />
      <Card className="w-full">
        <CardContent>
          <Collapsible className="rounded-md data-[state=open]:bg-muted">
            <CollapsibleTrigger asChild>
              <Button variant="ghost" className="group w-full">
                {t("settings.account.developer.searchIndex.technicalDetails", { defaultValue: "Technical details" })}
                <ChevronDown
                  aria-hidden="true"
                  className="ml-auto h-4 w-4 shrink-0 transition-transform group-data-[state=open]:rotate-180 motion-reduce:transition-none"
                />
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="flex flex-col gap-2 p-2.5 pt-0 text-sm">
              {searchStatus && (
                <dl className="mt-4 grid gap-4 text-sm sm:grid-cols-2">
                  <Diagnostic label={t("settings.account.developer.searchIndex.knownEncryptedRooms", { defaultValue: "Encrypted rooms currently known" })} value={searchStatus.totalEncryptedRooms} />
                  <Diagnostic label={t("settings.account.developer.searchIndex.fields.pendingCheckpoints", { defaultValue: "Pending checkpoints" })} value={searchStatus.pendingCheckpoints} />
                  <Diagnostic label={t("settings.account.developer.searchIndex.fields.currentRoom", { defaultValue: "Current room" })} value={searchStatus.currentRoomId} />
                  <Diagnostic label={t("settings.account.developer.searchIndex.newestMessage", { defaultValue: "Newest indexed message" })} value={formatTimestamp(searchStatus.lastIndexedTimestamp)} />
                  <Diagnostic label={t("settings.account.developer.searchIndex.fields.errors", { defaultValue: "Errors" })} value={searchStatus.errorCount} />
                  <Diagnostic label={t("settings.account.developer.searchIndex.fields.lastError", { defaultValue: "Last error" })} value={searchStatus.lastError} />
                  <Diagnostic label={t("settings.account.developer.searchIndex.jobId", { defaultValue: "Last job ID" })} value={searchJob?.jobId} />
                </dl>
              )}
              <div className="mt-4 space-y-2">
                <p className="text-sm text-muted-foreground">
                  {t("settings.account.developer.searchIndex.rebuildHint", {
                    defaultValue: "Rebuilding replaces this account's local index with the automatic history range. Older indexed messages will need to be indexed again.",
                  })}
                </p>
                <Button variant="outline" onClick={onRebuild} disabled={controlsDisabled}>
                  {searchJobAction === "rebuild"
                    ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    : <RotateCcw className="h-4 w-4" aria-hidden="true" />}
                  {t("settings.account.developer.searchIndex.rebuild", { defaultValue: "Rebuild index" })}
                </Button>
              </div>
            </CollapsibleContent>
          </Collapsible>
        </CardContent>
      </Card>
    </SettingsCard>
  );
}

function Diagnostic({ label, value }: { label: string; value: string | number | null | undefined }) {
  const { t } = useTranslation();
  return (
    <div>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="mt-1 break-all">{value ?? t("common.status.notSet", { defaultValue: "Not set" })}</dd>
    </div>
  );
}
