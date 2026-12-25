import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  Maximize2,
  Video,
  VolumeX,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import * as roomBridge from "@/core/bridge/rooms";
import type { MemberInfo } from "@/core/types";
import { Button } from "@/components/ui/button";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { localPart } from "@/shared/user-presentation";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { applyRemoteParticipantAudioPreference } from "../media/remote-audio-playback";
import {
  pickDefaultActivePipStreamKey,
  selectWatchedRemoteStreams,
} from "../model/watched-streams";
import {
  DEFAULT_REMOTE_PARTICIPANT_AUDIO_PREFERENCE,
  selectRemoteParticipantCaptureAudioPreference,
  useRemoteParticipantAudioPreferenceStore,
} from "../state/remote-participant-audio-preferences";
import { useVoiceStore } from "../state/voice-store";
import { ParticipantVideo } from "./participant-video";
import { StreamAudioControls } from "./stream-audio-controls";
import { VoiceParticipantAvatar } from "./voice-participant-avatar";
import { findMember, selectParticipantAudioTracks } from "./voice-room-participant-model";
import { StopWatchingIcon } from "./voice-room-stream-icons";

export type PipCorner =
  | "bottom-right"
  | "bottom-left"
  | "top-right"
  | "top-left";

export const PIP_CORNER_STORAGE_KEY = "tungstn.voice.pipCorner";
export const PIP_DRAG_THRESHOLD_PX = 6;

const PIP_EDGE_INSET_PX = 16;
const PIP_BOTTOM_INSET_PX = 80;

const CORNER_POSITION_CLASSES: Record<PipCorner, string> = {
  "bottom-right": "bottom-20 right-4",
  "bottom-left": "bottom-20 left-4",
  "top-right": "top-4 right-4",
  "top-left": "top-4 left-4",
};

function isPipCorner(value: unknown): value is PipCorner {
  return (
    value === "bottom-right"
    || value === "bottom-left"
    || value === "top-right"
    || value === "top-left"
  );
}

function readPersistedPipCorner(): PipCorner {
  try {
    const raw = window.localStorage.getItem(PIP_CORNER_STORAGE_KEY);
    if (isPipCorner(raw)) return raw;
  } catch {
    // Ignore storage access failures in restricted environments.
  }
  return "bottom-right";
}

function persistPipCorner(corner: PipCorner): void {
  try {
    window.localStorage.setItem(PIP_CORNER_STORAGE_KEY, corner);
  } catch {
    // Ignore storage access failures in restricted environments.
  }
}

export function resolveNearestPipCorner(
  centerX: number,
  centerY: number,
  containerWidth: number,
  containerHeight: number,
): PipCorner {
  const vertical = centerY < containerHeight / 2 ? "top" : "bottom";
  const horizontal = centerX < containerWidth / 2 ? "left" : "right";
  return `${vertical}-${horizontal}`;
}

export function clampPipDragPosition(
  left: number,
  top: number,
  pipWidth: number,
  pipHeight: number,
  containerWidth: number,
  containerHeight: number,
): { left: number; top: number } {
  const maxLeft = Math.max(PIP_EDGE_INSET_PX, containerWidth - pipWidth - PIP_EDGE_INSET_PX);
  const maxTop = Math.max(PIP_EDGE_INSET_PX, containerHeight - pipHeight - PIP_BOTTOM_INSET_PX);
  return {
    left: Math.min(Math.max(PIP_EDGE_INSET_PX, left), maxLeft),
    top: Math.min(Math.max(PIP_EDGE_INSET_PX, top), maxTop),
  };
}

export interface WatchedStreamPipProps {
  activeRoomId: string | null;
  presentedVoiceRoomId: string | null;
  hideWorkspaceBehindSettings: boolean;
  onReturnToRoom: (clientId: string, roomId: string) => void;
}

interface DragState {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  originLeft: number;
  originTop: number;
  pipWidth: number;
  pipHeight: number;
  containerWidth: number;
  containerHeight: number;
  hasMovedPastThreshold: boolean;
}

export function WatchedStreamPip({
  activeRoomId,
  presentedVoiceRoomId,
  hideWorkspaceBehindSettings,
  onReturnToRoom,
}: WatchedStreamPipProps) {
  const { t } = useTranslation();
  const joinState = useVoiceStore((s) => s.joinState);
  const stopWatchingRemoteVideoTrack = useVoiceStore((s) => s.stopWatchingRemoteVideoTrack);
  const setFocusedUserId = useVoiceStore((s) => s.setFocusedUserId);
  const setActivePipStreamKey = useVoiceStore((s) => s.setActivePipStreamKey);
  const myUserId = useClientStore((s) => s.myProfile?.user_id ?? null);
  const rooms = useRoomStore((s) => s.rooms);

  const session = joinState.status === "success" ? joinState.data : null;
  const sessionClientId = session?.clientId ?? null;
  const sessionRoomId = session?.roomId ?? null;

  const watchedRemoteStreams = useMemo(
    () => selectWatchedRemoteStreams(session, myUserId),
    [session, myUserId],
  );

  const activeStreamKey = useMemo(() => {
    if (!session || watchedRemoteStreams.length === 0) return null;
    const requested = session.activePipStreamKey ?? null;
    if (requested && watchedRemoteStreams.some((entry) => entry.streamKey === requested)) {
      return requested;
    }
    return pickDefaultActivePipStreamKey(
      session.roomId,
      watchedRemoteStreams.map((entry) => entry.streamKey),
      watchedRemoteStreams.map((entry) => entry.publication),
    );
  }, [session, watchedRemoteStreams]);

  const activeStreamIndex = useMemo(() => {
    if (!activeStreamKey) return -1;
    return watchedRemoteStreams.findIndex((entry) => entry.streamKey === activeStreamKey);
  }, [activeStreamKey, watchedRemoteStreams]);

  const activeStream = activeStreamIndex >= 0
    ? (watchedRemoteStreams[activeStreamIndex] ?? null)
    : null;

  const isViewingActiveVoiceRoom = Boolean(
    sessionRoomId
    && (activeRoomId === sessionRoomId || presentedVoiceRoomId === sessionRoomId),
  );

  const isVisible = Boolean(
    session
    && !hideWorkspaceBehindSettings
    && !isViewingActiveVoiceRoom
    && activeStream,
  );

  const [members, setMembers] = useState<MemberInfo[]>([]);
  const [corner, setCorner] = useState<PipCorner>(() => readPersistedPipCorner());
  const [dragPosition, setDragPosition] = useState<{ left: number; top: number } | null>(null);
  const [volumePopoverOpen, setVolumePopoverOpen] = useState(false);
  const [announcement, setAnnouncement] = useState("");

  const pipRef = useRef<HTMLElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const suppressNextClickRef = useRef(false);
  const suppressClickTimerRef = useRef<number | null>(null);
  const previousVisibleStreamRef = useRef<{ streamKey: string; displayName: string } | null>(null);
  const manualStopStreamKeyRef = useRef<string | null>(null);

  const clearSuppressNextClick = useCallback(() => {
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
    suppressNextClickRef.current = false;
  }, []);

  useEffect(() => clearSuppressNextClick, [clearSuppressNextClick]);

  useEffect(() => {
    if (!sessionClientId || !sessionRoomId || watchedRemoteStreams.length === 0) {
      setMembers((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    let cancelled = false;
    void roomBridge
      .getRoomMembers(sessionClientId, sessionRoomId)
      .then((nextMembers) => {
        if (!cancelled) setMembers(nextMembers);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [sessionClientId, sessionRoomId, watchedRemoteStreams.length]);

  const voiceRoom = useMemo(
    () => (sessionRoomId
      ? (rooms.find(
        (entry) => entry.client_id === sessionClientId && entry.room_id === sessionRoomId,
      ) ?? rooms.find((entry) => entry.room_id === sessionRoomId) ?? null)
      : null),
    [rooms, sessionClientId, sessionRoomId],
  );
  const voiceRoomName = voiceRoom?.display_name ?? (sessionRoomId ? localPart(sessionRoomId) : "");

  const activeMember = useMemo(() => {
    if (!session || !activeStream) return undefined;
    return findMember(
      activeStream.publication.participantIdentity,
      members,
      session.participantUserIds,
    );
  }, [activeStream, members, session]);

  const streamerDisplayName = useMemo(() => {
    if (!activeStream) return "";
    const memberName = activeMember?.display_name?.trim();
    if (memberName) return memberName;
    return localPart(activeStream.userId);
  }, [activeMember, activeStream]);

  const activeAudioTracks = useMemo(() => {
    if (!session || !activeStream) return [];
    return selectParticipantAudioTracks(
      activeStream.publication.participantIdentity,
      session.audioTracks,
    );
  }, [activeStream, session]);

  const captureAudioPreference = useRemoteParticipantAudioPreferenceStore((state) =>
    sessionClientId && activeStream?.userId
      ? selectRemoteParticipantCaptureAudioPreference(
        state,
        sessionClientId,
        activeStream.userId,
      )
      : DEFAULT_REMOTE_PARTICIPANT_AUDIO_PREFERENCE,
  );
  const setCaptureMuted = useRemoteParticipantAudioPreferenceStore((s) => s.setCaptureMuted);
  const setCaptureVolumePercent = useRemoteParticipantAudioPreferenceStore(
    (s) => s.setCaptureVolumePercent,
  );

  // Polite screen-reader announcements when PiP appears, is stopped, or stream ends.
  useEffect(() => {
    const previous = previousVisibleStreamRef.current;
    if (isVisible && activeStream) {
      if (!previous) {
        setAnnouncement(
          t("voice.pip.announcedShown", {
            name: streamerDisplayName,
            defaultValue: "Showing picture-in-picture stream from {{name}}.",
          }),
        );
      } else if (previous.streamKey !== activeStream.streamKey) {
        if (manualStopStreamKeyRef.current === previous.streamKey) {
          manualStopStreamKeyRef.current = null;
          setAnnouncement(
            t("voice.pip.announcedStopped", {
              name: previous.displayName,
              defaultValue: "Stopped watching {{name}}'s stream.",
            }),
          );
        } else if (
          !watchedRemoteStreams.some((entry) => entry.streamKey === previous.streamKey)
        ) {
          setAnnouncement(
            t("voice.pip.announcedEnded", {
              name: previous.displayName,
              defaultValue: "{{name}}'s stream ended.",
            }),
          );
        }
      }
      previousVisibleStreamRef.current = {
        streamKey: activeStream.streamKey,
        displayName: streamerDisplayName,
      };
      return;
    }

    if (previous) {
      if (manualStopStreamKeyRef.current === previous.streamKey) {
        manualStopStreamKeyRef.current = null;
        setAnnouncement(
          t("voice.pip.announcedStopped", {
            name: previous.displayName,
            defaultValue: "Stopped watching {{name}}'s stream.",
          }),
        );
      } else if (
        session
        && !isViewingActiveVoiceRoom
        && !hideWorkspaceBehindSettings
        && watchedRemoteStreams.length === 0
      ) {
        setAnnouncement(
          t("voice.pip.announcedEnded", {
            name: previous.displayName,
            defaultValue: "{{name}}'s stream ended.",
          }),
        );
      }
      manualStopStreamKeyRef.current = null;
      previousVisibleStreamRef.current = null;
    }
  }, [
    activeStream,
    hideWorkspaceBehindSettings,
    isViewingActiveVoiceRoom,
    isVisible,
    session,
    streamerDisplayName,
    t,
    watchedRemoteStreams,
  ]);

  const isDragging = dragPosition !== null;

  useEffect(() => {
    if (!isVisible) {
      setDragPosition(null);
      dragRef.current = null;
      setVolumePopoverOpen(false);
    }
  }, [isVisible]);

  useEffect(() => {
    if (!isVisible || !isDragging) return;
    const handleResize = () => {
      const pipEl = pipRef.current;
      const containerEl =
        (pipEl?.offsetParent as HTMLElement | null) ?? pipEl?.parentElement ?? null;
      if (!pipEl || !containerEl) return;
      const containerRect = containerEl.getBoundingClientRect();
      const pipRect = pipEl.getBoundingClientRect();
      if (dragRef.current) {
        dragRef.current.containerWidth = containerRect.width;
        dragRef.current.containerHeight = containerRect.height;
        dragRef.current.pipWidth = pipRect.width;
        dragRef.current.pipHeight = pipRect.height;
      }
      setDragPosition((previous) =>
        previous
          ? clampPipDragPosition(
            previous.left,
            previous.top,
            pipRect.width,
            pipRect.height,
            containerRect.width,
            containerRect.height,
          )
          : null,
      );
    };
    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("resize", handleResize);
    };
  }, [isDragging, isVisible]);

  const handleReturnToStream = useCallback(() => {
    if (!session || !activeStream) return;
    setFocusedUserId(activeStream.userId);
    onReturnToRoom(session.clientId, session.roomId);
  }, [activeStream, onReturnToRoom, session, setFocusedUserId]);

  const handleStopWatching = useCallback(() => {
    if (!activeStream) return;
    const stoppedKey = activeStream.streamKey;
    manualStopStreamKeyRef.current = stoppedKey;
    void stopWatchingRemoteVideoTrack(
      activeStream.publication.participantIdentity,
      activeStream.publication.trackSid,
    ).catch(() => {
      if (manualStopStreamKeyRef.current === stoppedKey) {
        manualStopStreamKeyRef.current = null;
      }
    });
  }, [activeStream, stopWatchingRemoteVideoTrack]);

  const handleSwitchStream = useCallback(
    (delta: -1 | 1) => {
      if (watchedRemoteStreams.length <= 1 || activeStreamIndex < 0) return;
      const nextIndex =
        (activeStreamIndex + delta + watchedRemoteStreams.length)
        % watchedRemoteStreams.length;
      const nextEntry = watchedRemoteStreams[nextIndex];
      if (nextEntry) {
        setActivePipStreamKey(nextEntry.streamKey);
      }
    },
    [activeStreamIndex, setActivePipStreamKey, watchedRemoteStreams],
  );

  const handlePointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    const target = event.target;
    if (
      target instanceof HTMLElement
      && target.closest("[data-pip-interactive='true'], button, [role='slider']")
    ) {
      return;
    }
    const pipEl = pipRef.current;
    const containerEl = pipEl?.offsetParent as HTMLElement | null ?? pipEl?.parentElement ?? null;
    if (!pipEl || !containerEl) return;

    const pipRect = pipEl.getBoundingClientRect();
    const containerRect = containerEl.getBoundingClientRect();

    dragRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      originLeft: pipRect.left - containerRect.left,
      originTop: pipRect.top - containerRect.top,
      pipWidth: pipRect.width,
      pipHeight: pipRect.height,
      containerWidth: containerRect.width,
      containerHeight: containerRect.height,
      hasMovedPastThreshold: false,
    };
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startClientX;
    const dy = event.clientY - drag.startClientY;
    if (!drag.hasMovedPastThreshold) {
      if (Math.hypot(dx, dy) < PIP_DRAG_THRESHOLD_PX) return;
      drag.hasMovedPastThreshold = true;
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Ignore synthetic test pointers that don't support pointer capture.
      }
    }
    const clamped = clampPipDragPosition(
      drag.originLeft + dx,
      drag.originTop + dy,
      drag.pipWidth,
      drag.pipHeight,
      drag.containerWidth,
      drag.containerHeight,
    );
    setDragPosition(clamped);
  };

  const finishDrag = (event: ReactPointerEvent<HTMLElement>, commitSnap: boolean) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (!drag.hasMovedPastThreshold) {
      setDragPosition(null);
      return;
    }
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore synthetic test pointers.
    }
    if (commitSnap) {
      const dx = event.clientX - drag.startClientX;
      const dy = event.clientY - drag.startClientY;
      const clamped = clampPipDragPosition(
        drag.originLeft + dx,
        drag.originTop + dy,
        drag.pipWidth,
        drag.pipHeight,
        drag.containerWidth,
        drag.containerHeight,
      );
      const nextCorner = resolveNearestPipCorner(
        clamped.left + drag.pipWidth / 2,
        clamped.top + drag.pipHeight / 2,
        drag.containerWidth,
        drag.containerHeight,
      );
      setCorner(nextCorner);
      persistPipCorner(nextCorner);
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current);
      }
      suppressNextClickRef.current = true;
      suppressClickTimerRef.current = window.setTimeout(() => {
        suppressClickTimerRef.current = null;
        suppressNextClickRef.current = false;
      }, 0);
    } else {
      clearSuppressNextClick();
    }
    setDragPosition(null);
  };

  const handleSurfaceClick = (event: ReactMouseEvent<HTMLElement>) => {
    if (suppressNextClickRef.current) {
      clearSuppressNextClick();
      return;
    }
    const target = event.target;
    if (
      target instanceof HTMLElement
      && target.closest("[data-pip-interactive='true'], button, [role='slider']")
    ) {
      return;
    }
    handleReturnToStream();
  };

  const controlsVisibleClass = volumePopoverOpen
    ? "opacity-100 pointer-events-auto"
    : "opacity-0 pointer-events-none group-hover/pip:opacity-100 group-hover/pip:pointer-events-auto group-focus-within/pip:opacity-100 group-focus-within/pip:pointer-events-auto";

  const multipleStreams = watchedRemoteStreams.length > 1;
  const isScreenShare = activeStream?.publication.source === "screen_share";
  const showMutedIndicator = Boolean(
    activeStream?.hasCaptureAudio && captureAudioPreference.muted,
  );
  const returnTooltip = t("voice.controls.returnToRoom", {
    roomName: voiceRoomName,
    defaultValue: "Return to {{roomName}}",
  });
  const stopWatchingLabel = t("voice.pip.stopWatching", {
    name: streamerDisplayName,
    defaultValue: "Stop watching {{name}}'s stream",
  });

  return (
    <>
      <div className="sr-only" aria-live="polite" role="status" data-slot="watched-stream-pip-live">
        {announcement}
      </div>

      {isVisible && session && activeStream && (
        <aside
          ref={pipRef}
          role="region"
          aria-label={t("voice.pip.regionAria", {
            name: streamerDisplayName,
            defaultValue: "Picture-in-picture stream from {{name}}",
          })}
          data-slot="watched-stream-pip"
          data-pip-corner={corner}
          data-pip-dragging={isDragging ? "true" : undefined}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={(event) => finishDrag(event, true)}
          onPointerCancel={(event) => finishDrag(event, false)}
          onClick={handleSurfaceClick}
          style={dragPosition ? { left: dragPosition.left, top: dragPosition.top } : undefined}
          className={cn(
            "group/pip absolute z-20 aspect-video w-80 max-w-[calc(100%-2rem)] select-none overflow-hidden rounded-xl border border-border/80 bg-card shadow-2xl",
            isDragging
              ? "cursor-grabbing transition-none"
              : cn(
                "cursor-pointer transition-all duration-200 ease-out motion-reduce:transition-none",
                CORNER_POSITION_CLASSES[corner],
              ),
          )}
        >
          {/* Video surface or loading-first-frame fallback */}
          {activeStream.videoTrack ? (
            <ParticipantVideo
              track={activeStream.videoTrack}
              audioTracks={activeAudioTracks}
              isLocal={false}
              compact={false}
              showDebugOverlay={false}
            />
          ) : (
            <div
              data-slot="watched-stream-pip-loading"
              className="flex h-full w-full flex-col items-center justify-center gap-2 bg-card/95 p-3"
            >
              <VoiceParticipantAvatar
                clientId={session.clientId}
                userId={activeStream.userId}
                displayName={streamerDisplayName}
                avatarUrl={activeMember?.avatar_url ?? null}
                isSpeaking={false}
                avatarSize="lg"
                ringStrength="subtle"
              />
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Loader2
                  className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
                <span>
                  {t("voice.pip.loadingStream", { defaultValue: "Loading stream..." })}
                </span>
              </div>
            </div>
          )}

          {/* Minimal at-rest status pill (top-left) */}
          <div
            data-slot="watched-stream-pip-status-pill"
            className={cn(
              "pointer-events-none absolute left-2 top-2 flex max-w-[calc(100%-1rem)] items-center gap-1.5 rounded-md bg-popover/85 px-2 py-0.5 text-xs font-medium text-popover-foreground shadow-sm ring-1 ring-border/50 backdrop-blur-sm transition-opacity duration-150 motion-reduce:transition-none",
              volumePopoverOpen
                ? "opacity-0"
                : "opacity-100 group-hover/pip:opacity-0 group-focus-within/pip:opacity-0",
            )}
          >
            {isScreenShare ? (
              <span
                aria-hidden="true"
                className="h-2 w-2 shrink-0 rounded-full bg-destructive"
              />
            ) : (
              <Video
                aria-hidden="true"
                className="h-3 w-3 shrink-0 text-primary"
              />
            )}
            <span className="truncate">{streamerDisplayName}</span>
            {showMutedIndicator && (
              <VolumeX
                aria-hidden="true"
                className="h-3 w-3 shrink-0 text-muted-foreground"
              />
            )}
            {multipleStreams && (
              <span className="shrink-0 tabular-nums text-[11px] text-muted-foreground">
                {activeStreamIndex + 1}/{watchedRemoteStreams.length}
              </span>
            )}
          </div>

          {/* Hover / focus-within top bar */}
          <div
            data-slot="watched-stream-pip-top-bar"
            className={cn(
              "absolute inset-x-0 top-0 flex items-start justify-between gap-2 bg-gradient-to-b from-black/75 via-black/40 to-transparent px-2.5 pb-4 pt-2 text-white transition-opacity duration-150 motion-reduce:transition-none",
              controlsVisibleClass,
            )}
          >
            <div className="min-w-0">
              <p className="truncate text-xs font-semibold leading-tight text-white">
                {streamerDisplayName}
              </p>
              <p className="truncate text-[11px] leading-tight text-white/75">
                #{voiceRoomName}
              </p>
            </div>
            <div
              data-pip-interactive="true"
              className="flex shrink-0 items-center gap-1"
              onClick={(event) => event.stopPropagation()}
            >
              <SimpleTooltip content={returnTooltip}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={returnTooltip}
                  onClick={handleReturnToStream}
                  className="h-7 w-7 rounded-md bg-black/45 text-white hover:bg-black/70 hover:text-white focus-visible:ring-1 focus-visible:ring-white"
                >
                  <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              </SimpleTooltip>
              <SimpleTooltip content={stopWatchingLabel}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={stopWatchingLabel}
                  onClick={handleStopWatching}
                  className="h-7 w-7 rounded-md bg-black/45 text-white hover:bg-destructive hover:text-destructive-foreground focus-visible:ring-1 focus-visible:ring-white"
                >
                  <StopWatchingIcon
                    stream={activeStream.publication}
                    className="h-3.5 w-3.5"
                  />
                </Button>
              </SimpleTooltip>
            </div>
          </div>

          {/* Hover / focus-within bottom bar */}
          {(activeStream.hasCaptureAudio || multipleStreams) && (
            <div
              data-slot="watched-stream-pip-bottom-bar"
              data-pip-interactive="true"
              onClick={(event) => event.stopPropagation()}
              className={cn(
                "absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 bg-gradient-to-t from-black/75 via-black/40 to-transparent px-2.5 pb-2 pt-4 transition-opacity duration-150 motion-reduce:transition-none",
                controlsVisibleClass,
              )}
            >
              <div>
                {activeStream.hasCaptureAudio && activeStream.userId && (
                  <StreamAudioControls
                    inline
                    muted={captureAudioPreference.muted}
                    volumePercent={captureAudioPreference.volumePercent}
                    onPopoverOpenChange={setVolumePopoverOpen}
                    onToggleMute={() => {
                      setCaptureMuted(
                        session.clientId,
                        activeStream.userId,
                        !captureAudioPreference.muted,
                      );
                      applyRemoteParticipantAudioPreference(
                        session.clientId,
                        activeStream.userId,
                        [activeStream.publication.participantIdentity],
                      );
                    }}
                    onVolumeChange={(nextVolume) => {
                      setCaptureVolumePercent(
                        session.clientId,
                        activeStream.userId,
                        nextVolume,
                      );
                      applyRemoteParticipantAudioPreference(
                        session.clientId,
                        activeStream.userId,
                        [activeStream.publication.participantIdentity],
                      );
                    }}
                  />
                )}
              </div>

              {multipleStreams && (
                <div
                  data-slot="watched-stream-pip-switcher"
                  className="flex items-center gap-0.5 rounded-full bg-card/95 px-1 py-0.5 text-card-foreground shadow-lg ring-1 ring-border/70 backdrop-blur-sm"
                >
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={t("voice.pip.previousStream", {
                      defaultValue: "Previous watched stream",
                    })}
                    onClick={() => handleSwitchStream(-1)}
                    className="h-6 w-6 rounded-full"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                  <span className="px-1 text-[11px] font-medium tabular-nums text-foreground">
                    {activeStreamIndex + 1} / {watchedRemoteStreams.length}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={t("voice.pip.nextStream", {
                      defaultValue: "Next watched stream",
                    })}
                    onClick={() => handleSwitchStream(1)}
                    className="h-6 w-6 rounded-full"
                  >
                    <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                </div>
              )}
            </div>
          )}
        </aside>
      )}
    </>
  );
}
