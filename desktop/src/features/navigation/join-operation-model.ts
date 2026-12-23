import type {
  RoomAccessPreview,
  RoomJoinPhase,
  RoomJoinProgress,
  RoomType,
} from "@/core/types";
import { RoomType as RoomTypeValue } from "@/core/types";
import type { ActiveMetaSpace } from "@/stores/space-store";
import {
  classifyRoomAddress,
  resolveJoinTargetDisplayName,
  type RoomJoinErrorCategory,
} from "@/lib/room-join";

export interface JoinNavigationOrigin {
  clientId: string;
  activeRoomId: string | null;
  activeSpaceId: string | null;
  activeMetaSpace: ActiveMetaSpace | null;
}

export type JoinOperationKind = "join" | "accept-invite" | "knock";
export type JoinOperationStatus = "running" | "succeeded" | "error";

export interface JoinOperationJob {
  operationId: string;
  clientId: string;
  address: string;
  kind: JoinOperationKind;
  status: JoinOperationStatus;
  phase: RoomJoinPhase;
  startedAt: number;
  finishedAt: number | null;
  serverName: string | null;
  roomId: string | null;
  displayName: string;
  avatarUrl: string | null;
  roomType: RoomType;
  isDirect: boolean;
  preview: RoomAccessPreview | null;
  knockReason: string | null;
  origin: JoinNavigationOrigin;
  errorMessage: string | null;
  errorCategory: RoomJoinErrorCategory | null;
}

export interface AutoNavigationCheckContext {
  activeClientId: string | null;
  activeRoomId: string | null;
  activeSpaceId: string | null;
  activeMetaSpace: ActiveMetaSpace | null;
  originDraftText: string;
  originHasReply?: boolean;
}

export function createJoinOperationJob(params: {
  operationId: string;
  clientId: string;
  address: string;
  kind: JoinOperationKind;
  preview: RoomAccessPreview | null;
  knockReason?: string | null;
  origin: JoinNavigationOrigin;
  now?: number;
}): JoinOperationJob {
  const classified = classifyRoomAddress(params.address);
  const initialPhase: RoomJoinPhase =
    params.kind === "join" && classified.status === "valid" && classified.kind === "alias"
      ? "resolving_address"
      : "joining_server";
  const serverName = classified.status === "valid" ? classified.serverName : null;

  return {
    operationId: params.operationId,
    clientId: params.clientId,
    address: params.address,
    kind: params.kind,
    status: "running",
    phase: initialPhase,
    startedAt: params.now ?? Date.now(),
    finishedAt: null,
    serverName,
    roomId: params.preview?.room_id ?? null,
    displayName: resolveJoinTargetDisplayName(params.address, params.preview, params.preview?.room_id ?? null),
    avatarUrl: params.preview?.avatar_url ?? null,
    roomType: params.preview?.room_type ?? RoomTypeValue.Default,
    isDirect: params.preview?.is_direct ?? false,
    preview: params.preview,
    knockReason: params.knockReason ?? null,
    origin: params.origin,
    errorMessage: null,
    errorCategory: null,
  };
}

export function applyProgressToJoinJobs(
  jobs: readonly JoinOperationJob[],
  progress: RoomJoinProgress,
): JoinOperationJob[] {
  let changed = false;
  const next = jobs.map((job) => {
    if (
      job.operationId !== progress.operationId
      || job.clientId !== progress.clientId
      || job.status !== "running"
    ) {
      return job;
    }

    const nextServerName = progress.serverName ?? job.serverName;
    const nextRoomId = progress.roomId ?? job.roomId;
    if (
      job.phase === progress.phase
      && job.serverName === nextServerName
      && job.roomId === nextRoomId
    ) {
      return job;
    }

    changed = true;
    return {
      ...job,
      phase: progress.phase,
      serverName: nextServerName,
      roomId: nextRoomId,
    };
  });

  return changed ? next : [...jobs];
}

export function shouldAutoNavigateAfterJoin(
  job: Pick<JoinOperationJob, "clientId" | "origin">,
  current: AutoNavigationCheckContext,
): boolean {
  if (current.activeClientId !== job.clientId) return false;
  if (current.activeRoomId !== job.origin.activeRoomId) return false;
  if (current.activeSpaceId !== job.origin.activeSpaceId) return false;
  if (current.activeMetaSpace !== job.origin.activeMetaSpace) return false;
  if (
    job.origin.activeRoomId !== null
    && (current.originDraftText.trim().length > 0 || current.originHasReply === true)
  ) {
    return false;
  }
  return true;
}

export function findDuplicateRunningJoinJob(
  jobs: readonly JoinOperationJob[],
  clientId: string,
  address: string,
  kind: JoinOperationKind,
): JoinOperationJob | undefined {
  const normalized = address.trim().toLowerCase();
  return jobs.find((job) => (
    job.status === "running"
    && job.clientId === clientId
    && job.kind === kind
    && job.address.trim().toLowerCase() === normalized
  ));
}
