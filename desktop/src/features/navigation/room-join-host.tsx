import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { StatusPanel } from "@/components/ui/status-panel";
import { RoomType } from "@/core/types";
import { changeDraft, draftKey, useDraftStore } from "@/features/timeline";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import type { JoinOperationJob } from "./join-operation-model";
import { useJoinOperationStore } from "./join-operation-store";

const MAX_VISIBLE_JOIN_JOBS = 2;
const ELAPSED_TIMER_THRESHOLD_SECONDS = 3;

export interface RoomJoinHostProps {
  onOpenJoinByAddress?: (address: string) => void;
}

function useElapsedTick(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [active]);

  return now;
}

function canRefillComposerJoinCommand(clientId: string, activeRoomId: string | null): boolean {
  if (!activeRoomId) return false;
  if (useClientStore.getState().activeClientId !== clientId) return false;

  const existingEntry = useDraftStore.getState().entries[draftKey(clientId, activeRoomId)];
  const existingDraft = existingEntry?.draft.text ?? "";
  if (existingDraft.trim().length > 0 || (existingEntry?.draft.reply !== null && existingEntry?.draft.reply !== undefined)) {
    return false;
  }

  return document.querySelector('[data-message-composer="room"] [data-command-target="composer-input"]') !== null;
}

function focusComposerJoinAddressInput(): void {
  requestAnimationFrame(() => {
    const input = document.querySelector<HTMLInputElement>(
      '[data-message-composer="room"] [data-slash-command-param-input="roomAddress"]',
    );
    if (!input) return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
  });
}

function RunningJobBanner({
  job,
  now,
  onCancel,
}: {
  job: JoinOperationJob;
  now: number;
  onCancel: (operationId: string) => void;
}) {
  const { t } = useTranslation();
  const elapsedSeconds = Math.max(0, Math.floor((now - job.startedAt) / 1_000));
  const showElapsed = job.kind === "join"
    && job.phase === "joining_server"
    && elapsedSeconds >= ELAPSED_TIMER_THRESHOLD_SECONDS;

  let label: string;
  if (job.kind === "knock") {
    label = t("navigation.roomJoin.knocking", {
      target: job.displayName,
      defaultValue: "Requesting access to {{target}}…",
    });
  } else if (job.kind === "accept-invite") {
    label = t("navigation.roomJoin.acceptingInvite", {
      target: job.displayName,
      defaultValue: "Accepting invite to {{target}}…",
    });
  } else if (job.phase === "resolving_address") {
    label = t("navigation.roomJoin.resolvingAddress", {
      target: job.displayName,
      defaultValue: "Resolving {{target}}…",
    });
  } else if (job.phase === "syncing_room") {
    label = t("navigation.roomJoin.syncingRoom", {
      target: job.displayName,
      defaultValue: "Joined — syncing {{target}}…",
    });
  } else if (job.serverName) {
    label = t("navigation.roomJoin.joiningServer", {
      target: job.displayName,
      server: job.serverName,
      defaultValue: "Joining {{target}} via {{server}}…",
    });
  } else {
    label = t("navigation.roomJoin.joining", {
      target: job.displayName,
      defaultValue: "Joining {{target}}…",
    });
  }

  return (
    <div
      className="pointer-events-auto relative overflow-hidden rounded-lg border border-border/80 bg-card/95 shadow-lg backdrop-blur-sm"
      data-room-join-job={job.operationId}
      data-room-join-status="running"
      data-room-join-phase={job.phase}
    >
      <StatusPanel
        layout="banner"
        variant="info"
        className="border-b-0"
        action={(
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => onCancel(job.operationId)}
          >
            {t("common.actions.cancel", { defaultValue: "Cancel" })}
          </Button>
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <Avatar
            src={job.avatarUrl}
            fallback={job.displayName}
            alt=""
            clientId={job.clientId}
            size="xs"
            shape={job.roomType === RoomType.Space ? "square" : "round"}
          />
          <span className="min-w-0 truncate text-foreground">{label}</span>
          {showElapsed && (
            <span
              className="shrink-0 text-xs text-muted-foreground tabular-nums"
              data-room-join-elapsed
            >
              {t("navigation.roomJoin.elapsedSeconds", {
                seconds: elapsedSeconds,
                defaultValue: "{{seconds}}s",
              })}
            </span>
          )}
        </div>
      </StatusPanel>
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 overflow-hidden bg-primary/15"
      >
        <div className="composer-upload-indeterminate h-full w-1/3 bg-primary/70 motion-reduce:w-full motion-reduce:animate-none" />
      </div>
    </div>
  );
}

function SucceededJobBanner({
  job,
  onOpen,
  onDismiss,
}: {
  job: JoinOperationJob;
  onOpen: (operationId: string) => void;
  onDismiss: (operationId: string) => void;
}) {
  const { t } = useTranslation();
  const isKnock = job.kind === "knock";
  const label = isKnock
    ? t("navigation.roomJoin.knockSucceeded", {
      target: job.displayName,
      defaultValue: "Access requested for {{target}}",
    })
    : t("navigation.roomJoin.joinedTarget", {
      target: job.displayName,
      defaultValue: "Joined {{target}}",
    });

  return (
    <div
      className="pointer-events-auto overflow-hidden rounded-lg border border-border/80 bg-card/95 shadow-lg backdrop-blur-sm"
      data-room-join-job={job.operationId}
      data-room-join-status="succeeded"
    >
      <StatusPanel
        layout="banner"
        variant="success"
        className="border-b-0"
        action={(
          <>
            {!isKnock && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => onOpen(job.operationId)}
              >
                {t("navigation.roomJoin.open", { defaultValue: "Open" })}
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => onDismiss(job.operationId)}
            >
              {t("common.actions.dismiss", { defaultValue: "Dismiss" })}
            </Button>
          </>
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <Avatar
            src={job.avatarUrl}
            fallback={job.displayName}
            alt=""
            clientId={job.clientId}
            size="xs"
            shape={job.roomType === RoomType.Space ? "square" : "round"}
          />
          <span className="min-w-0 truncate text-foreground">{label}</span>
        </div>
      </StatusPanel>
    </div>
  );
}

function ErrorJobBanner({
  job,
  onRetry,
  onEdit,
  onDismiss,
}: {
  job: JoinOperationJob;
  onRetry: (operationId: string) => void;
  onEdit: (job: JoinOperationJob) => void;
  onDismiss: (operationId: string) => void;
}) {
  const { t } = useTranslation();
  const message = job.errorMessage || t("roomJoin.errors.joinFailed", {
    defaultValue: "Couldn't join this room.",
  });

  return (
    <div
      className="pointer-events-auto overflow-hidden rounded-lg border border-border/80 bg-card/95 shadow-lg backdrop-blur-sm"
      data-room-join-job={job.operationId}
      data-room-join-status="error"
    >
      <StatusPanel
        layout="banner"
        variant="error"
        className="border-b-0"
        action={(
          <>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => onRetry(job.operationId)}
            >
              {t("common.actions.retry", { defaultValue: "Retry" })}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => onEdit(job)}
            >
              {t("common.actions.edit", { defaultValue: "Edit" })}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => onDismiss(job.operationId)}
            >
              {t("common.actions.dismiss", { defaultValue: "Dismiss" })}
            </Button>
          </>
        )}
      >
        <span className="min-w-0 truncate text-foreground">{message}</span>
      </StatusPanel>
    </div>
  );
}

export function RoomJoinHost({ onOpenJoinByAddress }: RoomJoinHostProps) {
  const { t } = useTranslation();
  const activeClientId = useClientStore((state) => state.activeClientId);
  const jobs = useJoinOperationStore((state) => state.jobs);
  const cancelJoin = useJoinOperationStore((state) => state.cancelJoin);
  const retryJoin = useJoinOperationStore((state) => state.retryJoin);
  const dismissJob = useJoinOperationStore((state) => state.dismissJob);
  const openJoinedTarget = useJoinOperationStore((state) => state.openJoinedTarget);

  const clientJobs = activeClientId
    ? jobs.filter((job) => job.clientId === activeClientId)
    : [];
  const visibleJobs = clientJobs.slice(0, MAX_VISIBLE_JOIN_JOBS);
  const hiddenCount = Math.max(0, clientJobs.length - visibleJobs.length);
  const hasRunningJoin = visibleJobs.some(
    (job) => job.status === "running" && job.kind === "join" && job.phase === "joining_server",
  );
  const now = useElapsedTick(hasRunningJoin);

  const handleEditFailedJoin = useCallback((job: JoinOperationJob) => {
    const activeRoomId = useRoomStore.getState().activeRoomId;
    dismissJob(job.operationId);

    if (canRefillComposerJoinCommand(job.clientId, activeRoomId)) {
      const nextCommand = `/join ${job.address}`;
      changeDraft(job.clientId, activeRoomId!, {
        text: nextCommand,
        cursorPosition: nextCommand.length,
      });
      focusComposerJoinAddressInput();
      return;
    }

    onOpenJoinByAddress?.(job.address);
  }, [dismissJob, onOpenJoinByAddress]);

  if (visibleJobs.length === 0) return null;

  return (
    <div
      className="flex w-full flex-col gap-1.5"
      data-room-join-host
    >
      {visibleJobs.map((job) => {
        if (job.status === "running") {
          return (
            <RunningJobBanner
              key={job.operationId}
              job={job}
              now={now}
              onCancel={(operationId) => { void cancelJoin(operationId); }}
            />
          );
        }
        if (job.status === "succeeded") {
          return (
            <SucceededJobBanner
              key={job.operationId}
              job={job}
              onOpen={openJoinedTarget}
              onDismiss={dismissJob}
            />
          );
        }
        return (
          <ErrorJobBanner
            key={job.operationId}
            job={job}
            onRetry={retryJoin}
            onEdit={handleEditFailedJoin}
            onDismiss={dismissJob}
          />
        );
      })}
      {hiddenCount > 0 && (
        <div
          className="pointer-events-auto self-center rounded-full border border-border/80 bg-card/95 px-2.5 py-0.5 text-xs text-muted-foreground shadow-sm"
          data-room-join-overflow
        >
          {t("navigation.roomJoin.moreJobs", {
            count: hiddenCount,
            defaultValue: "+{{count}} more",
          })}
        </div>
      )}
    </div>
  );
}
