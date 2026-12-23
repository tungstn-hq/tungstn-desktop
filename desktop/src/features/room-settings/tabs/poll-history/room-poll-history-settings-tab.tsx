import { RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { RoomPollHistoryEntry } from "@/core/types";
import { SettingsPanel, SettingsPanelHeading } from "@/shared/settings-shell";
import type { RoomSettingsContext } from "../../context/room-settings-context";

function formatPollTimestamp(timestamp: number): string {
  return new Date(timestamp).toLocaleString();
}

function pollCard(
  poll: RoomPollHistoryEntry,
  labels: {
    answers: string;
    created: string;
    ended: string;
    event: string;
    no: string;
    responses: string;
    yes: string;
  },
) {
  return (
    <SettingsPanel
      key={poll.event_id}
      heading={(
        <SettingsPanelHeading
          title={poll.question}
          description={poll.sender_id}
        />
      )}
    >
      {poll.answers.length > 0 && (
        <div className="space-y-1">
          <div className="text-xs font-medium text-muted-foreground">{labels.answers}</div>
          <ul className="space-y-1">
            {poll.answers.map((answer) => (
              <li
                key={answer.id}
                className="flex items-center justify-between gap-3 py-2"
              >
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium text-foreground">
                    {answer.text}
                  </div>
                  <div className="truncate text-xs text-muted-foreground">
                    {answer.id}
                  </div>
                </div>
                <div className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
                  {answer.vote_count}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      <dl className="space-y-1">
        <div className="flex items-start justify-between gap-4 py-1.5">
          <dt className="text-sm font-medium text-foreground">{labels.responses}</dt>
          <dd className="text-right text-sm text-muted-foreground">{poll.response_count}</dd>
        </div>
        <div className="flex items-start justify-between gap-4 py-1.5">
          <dt className="text-sm font-medium text-foreground">{labels.ended}</dt>
          <dd className="text-right text-sm text-muted-foreground">
            {poll.has_ended ? labels.yes : labels.no}
          </dd>
        </div>
        <div className="flex items-start justify-between gap-4 py-1.5">
          <dt className="text-sm font-medium text-foreground">{labels.created}</dt>
          <dd className="text-right text-sm text-muted-foreground">
            {formatPollTimestamp(poll.timestamp)}
          </dd>
        </div>
        <div className="flex items-start justify-between gap-4 py-1.5">
          <dt className="text-sm font-medium text-foreground">{labels.event}</dt>
          <dd className="max-w-[28rem] break-words text-right text-sm text-muted-foreground">
            {poll.event_id}
          </dd>
        </div>
      </dl>
    </SettingsPanel>
  );
}

export function RoomPollHistorySettingsTab({
  isLoadingPollHistoryState,
  pollHistoryState,
  pollHistoryStateError,
  reloadPollHistoryState,
}: RoomSettingsContext) {
  const { t } = useTranslation();
  const polls = pollHistoryState?.polls ?? [];
  const labels = {
    answers: t("roomSettings.pollHistory.answers", { defaultValue: "Answers" }),
    created: t("roomSettings.pollHistory.created", { defaultValue: "Created" }),
    ended: t("roomSettings.pollHistory.ended", { defaultValue: "Ended" }),
    event: t("roomSettings.pollHistory.event", { defaultValue: "Event" }),
    no: t("common.values.no", { defaultValue: "No" }),
    responses: t("roomSettings.pollHistory.responses", { defaultValue: "Responses" }),
    yes: t("common.values.yes", { defaultValue: "Yes" }),
  };

  return (
    <div className="space-y-10">
      <div className="flex justify-end">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={isLoadingPollHistoryState}
          onClick={() => void reloadPollHistoryState()}
        >
          <RefreshCw className="h-4 w-4" />
          {t("common.refresh", { defaultValue: "Refresh" })}
        </Button>
      </div>

      {pollHistoryStateError && (
        <div className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {pollHistoryStateError}
        </div>
      )}

      {isLoadingPollHistoryState && !pollHistoryState && (
        <p className="text-sm text-muted-foreground">
          {t("roomSettings.pollHistory.loading", { defaultValue: "Loading poll history..." })}
        </p>
      )}

      {pollHistoryState && !pollHistoryState.is_supported && (
        <p className="text-sm text-muted-foreground">
          {t("roomSettings.pollHistory.unsupported", {
            defaultValue: "Poll history is unavailable for this room.",
          })}
        </p>
      )}

      {pollHistoryState?.is_supported && polls.length === 0 && (
        <p className="text-sm text-muted-foreground">
          {t("roomSettings.pollHistory.empty", {
            defaultValue: "No polls were found for this room.",
          })}
        </p>
      )}

      {pollHistoryState?.is_supported
        && polls.map((poll) => pollCard(poll, labels))}
    </div>
  );
}
