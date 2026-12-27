/**
 * VoiceRoomView — full-screen voice channel view.
 *
 * Two layout modes:
 *   Grid   (default) — all participants share the available space equally.
 *   Focus  (click a tile) — one large main tile + compact strip of all
 *          participants at the bottom. Click the same tile again or any
 *          strip tile to change / clear focus.
 *
 * All chrome (header, controls) is hidden by default and revealed on hover
 * with a landing transition. Per-tile name badges reveal only on tile hover.
 *
 * The parent passes `chatContent` (a rendered ChatView) to avoid a circular
 * dependency between features/voice and features/timeline.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { UserMenuRoomContext } from "@/components/user-context-menu";
import { PanelResizeHandle } from "@/components/ui/panel-resize-handle";
import { commandIds } from "@/core/commands/ids";
import { useCommandHandler } from "@/core/commands/use-command";
import {
    type VoiceAudioTrack,
    type VoiceVideoPublication,
    type VoiceVideoTrack,
    useVoiceStore,
} from "../state/voice-store";
import { useRoomStore } from "@/stores/room-store";
import { useClientStore } from "@/stores/client-store";
import { useRoomPermissions } from "@/features/permissions";
import { RoomUpgradeBanner, useRoomReplacementState } from "@/features/rooms";
import * as roomBridge from "@/core/bridge/rooms";
import type { MemberInfo } from "@/core/types";
import { localPart } from "@/shared/user-presentation";
import {
    type CanonicalVoiceParticipant,
    groupVoiceParticipantsByUser,
    selectResolvedParticipantIdentities,
} from "@/shared/matrix-participant-identity";
import { ScreenShareDialog } from "./screen-share-dialog";
import { ScreenSharePerformanceNotice } from "./screen-share-performance-notice";
import { canUseNativeScreenShareForSession } from "../media/native-screen-share";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { useObservedElementSize } from "@/hooks/use-observed-element-size";
import {
    computeGrid,
    findMember,
    gridAvatarSize,
    gridTileOverlapsStageControls,
    gridTilePosition,
    isLocalParticipantIdentity,
    selectParticipantAudioTracks,
    selectParticipantVideoTrack,
    type TileData,
    videoStreamKey,
} from "./voice-room-participant-model";
import { ParticipantTile, StripTile } from "./voice-room-participant-tiles";
import { PreJoinView } from "./voice-room-prejoin";
import { VoiceRoomControlOverlay, VoiceRoomHeaderOverlay } from "./voice-room-overlays";
import {
    deriveVoiceParticipantStatus,
    resolveLocalVoiceAudioState,
    resolveSessionLocalParticipantIdentity,
} from "../model/voice-participant-status";
import type { VoiceAudioPublication, VoiceState } from "../model/voice-types";
import { useRoomVoicePreviewParticipants } from "../state/use-room-voice-preview-participants";

// ── Main view ─────────────────────────────────────────────────

const EMPTY_PARTICIPANTS: string[] = [];
const EMPTY_PARTICIPANT_USER_IDS: Record<string, string> = {};
const EMPTY_ACTIVE_SPEAKERS: string[] = [];
const EMPTY_PARTICIPANT_MUTE_STATES: Record<string, boolean> = {};
const EMPTY_VIDEO_PUBLICATIONS: VoiceVideoPublication[] = [];
const EMPTY_VIDEO_TRACKS: VoiceVideoTrack[] = [];
const EMPTY_AUDIO_PUBLICATIONS: VoiceAudioPublication[] = [];
const EMPTY_AUDIO_TRACKS: VoiceAudioTrack[] = [];
const EMPTY_WATCHED_STREAM_KEYS: string[] = [];

export function selectVoiceRoomPresentationState(
    state: Pick<VoiceState, "joinState">,
    roomId: string,
    clientId: string,
) {
    const joinState = state.joinState;
    const session = joinState.status === "success" && joinState.data.roomId === roomId
        ? joinState.data
        : null;
    const isLoading = joinState.status === "loading"
        && joinState.clientId === clientId
        && joinState.roomId === roomId;
    const joinError = joinState.status === "failure"
        && joinState.clientId === clientId
        && joinState.roomId === roomId
        ? joinState.error
        : null;

    return {
        sessionId: session?.sessionId ?? null,
        nativeSession: Boolean(session?.nativeMedia),
        localParticipantIdentity: resolveSessionLocalParticipantIdentity(session),
        e2eeEnabled: Boolean(
            session?.e2eeEnabled
            && !session.e2eeError
            && !session.e2eeVerificationRequired,
        ),
        participants: session?.participants ?? EMPTY_PARTICIPANTS,
        participantUserIds: session?.participantUserIds ?? EMPTY_PARTICIPANT_USER_IDS,
        activeSpeakers: session?.nativeMedia
            ? EMPTY_ACTIVE_SPEAKERS
            : (session?.activeSpeakers ?? EMPTY_ACTIVE_SPEAKERS),
        participantMuteStates: session?.participantMuteStates ?? EMPTY_PARTICIPANT_MUTE_STATES,
        isMuted: session?.isMuted ?? false,
        isDeafened: session?.isDeafened ?? false,
        isCameraSharing: session?.isCameraSharing ?? false,
        isCameraSharingPending: session?.isCameraSharingPending ?? false,
        isScreenSharing: session?.isScreenSharing ?? false,
        isScreenSharingPending: session?.isScreenSharingPending ?? false,
        mediaError: session?.mediaError ?? null,
        videoPublications: session?.videoPublications ?? EMPTY_VIDEO_PUBLICATIONS,
        videoTracks: session?.videoTracks ?? EMPTY_VIDEO_TRACKS,
        audioPublications: session?.audioPublications ?? EMPTY_AUDIO_PUBLICATIONS,
        audioTracks: session?.audioTracks ?? EMPTY_AUDIO_TRACKS,
        watchedVideoStreamKeys: session?.watchedVideoStreamKeys ?? EMPTY_WATCHED_STREAM_KEYS,
        hasExplicitWatchedState: session?.watchedVideoStreamKeys !== undefined,
        focusedUserId: session?.focusedUserId ?? null,
        nativeMedia: session?.nativeMedia,
        isLoading,
        pendingManualMuted: joinState.status === "loading" ? joinState.manualMuted : false,
        pendingDeafened: joinState.status === "loading" ? joinState.isDeafened : false,
        joinError,
    };
}

export interface VoiceRoomViewProps {
    roomId: string;
    onOpenRoomSettings?: (roomId: string) => void;
    onOpenVoiceSettings?: () => void;
    /**
     * Rendered ChatView element (or render prop receiving panel controls) from
     * the parent — avoids a circular dep between features/voice and features/timeline.
     */
    chatContent?: React.ReactNode | ((controls: { onClose: () => void }) => React.ReactNode);
}

export function VoiceRoomView({
    roomId,
    chatContent,
    onOpenRoomSettings,
    onOpenVoiceSettings = () => undefined,
}: VoiceRoomViewProps) {
    const { t } = useTranslation();
    const activeClientId = useClientStore((s) => s.activeClientId);
    const rooms = useRoomStore((state) => state.rooms);
    const room = useMemo(() => {
        if (activeClientId) {
            const scoped = rooms.find(
                (entry) => entry.client_id === activeClientId && entry.room_id === roomId,
            );
            if (scoped) return scoped;
        }
        return rooms.find((entry) => entry.room_id === roomId);
    }, [activeClientId, roomId, rooms]);
    const clientId = room?.client_id ?? "";
    const roomName = room?.display_name ?? localPart(roomId);
    const successorRoomId = room?.upgrade.successor_room_id ?? null;
    const isReplaced = Boolean(successorRoomId);
    const successorRoom = useMemo(
        () => (successorRoomId && room
            ? (rooms.find(
                (entry) => entry.client_id === room.client_id && entry.room_id === successorRoomId,
            ) ?? null)
            : null),
        [room, rooms, successorRoomId],
    );
    const replacement = useRoomReplacementState({
        clientId,
        successorRoomId: room?.membership === "Joined" ? successorRoomId : null,
        successorRoom,
    });
    const voice = useVoiceStore(useShallow((state) =>
        selectVoiceRoomPresentationState(state, roomId, clientId)
    ));
    const roomPermissions = useRoomPermissions(clientId, roomId, {
        enabled: Boolean(clientId) && !isReplaced,
    });
    const canJoinVoice = !isReplaced
        && (roomPermissions.status === "ready"
            ? Boolean(roomPermissions.value.can_join_voice)
            : true);
    const toggleMute = useCommandHandler(commandIds.voiceToggleMute);
    const toggleDeafen = useCommandHandler(commandIds.voiceToggleDeafen);
    const leaveVoiceCall = useCommandHandler(commandIds.voiceLeaveCall);
    const setCameraSharing = useVoiceStore((s) => s.setCameraSharing);
    const setScreenSharing = useVoiceStore((s) => s.setScreenSharing);
    const watchRemoteVideoTrack = useVoiceStore((s) => s.watchRemoteVideoTrack);
    const stopWatchingRemoteVideoTrack = useVoiceStore((s) => s.stopWatchingRemoteVideoTrack);
    const setFocusedUserId = useVoiceStore((s) => s.setFocusedUserId);
    const myProfile = useClientStore((s) => s.myProfile);
    const myUserId = myProfile?.user_id ?? null;
    const developerMode = usePreference<boolean>(preferenceKeys.developerMode, false);
    const videoDebugOverlay = usePreference<boolean>(
        preferenceKeys.voipVideoDebugOverlay,
        false,
    );

    const [members, setMembers] = useState<MemberInfo[]>([]);
    const [showChat, setShowChat] = useState(false);
    const [screenShareDialogOpen, setScreenShareDialogOpen] = useState(false);
    const { ref: voicePaneRef, size: voicePaneSize } = useObservedElementSize<HTMLDivElement>();

    const refreshMembers = useCallback(() => {
        if (!clientId) return;
        roomBridge.getRoomMembers(clientId, roomId).then(setMembers).catch(() => undefined);
    }, [clientId, roomId]);

    useEffect(() => {
        refreshMembers();
    }, [refreshMembers]);

    const previewParticipants = useRoomVoicePreviewParticipants({
        clientId,
        roomId,
        members,
        myProfile,
        enabled: !voice.sessionId && !voice.isLoading && !isReplaced && Boolean(clientId),
        onMissingMember: refreshMembers,
    });

    const pendingParticipants = voice.isLoading && myUserId ? [myUserId] : EMPTY_PARTICIPANTS;
    const pendingParticipantUserIds = voice.isLoading && myUserId
        ? { [myUserId]: myUserId }
        : EMPTY_PARTICIPANT_USER_IDS;
    const participants = voice.sessionId ? voice.participants : pendingParticipants;
    const participantUserIds = voice.sessionId
        ? voice.participantUserIds
        : pendingParticipantUserIds;
    const knownUserIds = useMemo(() => {
        const ids = members.map((member) => member.user_id);
        if (myUserId && !ids.includes(myUserId)) {
            ids.push(myUserId);
        }
        return ids;
    }, [members, myUserId]);
    const visibleParticipants = useMemo(() => {
        const resolvedIdentities = selectResolvedParticipantIdentities(
            participants,
            participantUserIds,
        );
        return groupVoiceParticipantsByUser(
            resolvedIdentities,
            participantUserIds,
            knownUserIds,
        );
    }, [knownUserIds, participantUserIds, participants]);
    const activeSpeakers = voice.activeSpeakers;
    const localAudio = resolveLocalVoiceAudioState(
        voice.sessionId
            ? { isMuted: voice.isMuted, isDeafened: voice.isDeafened }
            : null,
        voice.isLoading
            ? { manualMuted: voice.pendingManualMuted, isDeafened: voice.pendingDeafened }
            : undefined,
    );
    const localMuted = localAudio.isMuted;
    const isDeafened = localAudio.isDeafened;
    const participantMuteStates = voice.participantMuteStates;
    const isCameraSharing = voice.isCameraSharing;
    const isCameraSharingPending = voice.isCameraSharingPending;
    const isScreenSharing = voice.isScreenSharing;
    const isScreenSharingPending = voice.isScreenSharingPending;
    const mediaError = voice.mediaError;
    const videoPublications = voice.videoPublications;
    const videoTracks = voice.videoTracks;
    const audioPublications = voice.audioPublications;
    const audioTracks = voice.audioTracks;
    const hasVideoTracks = videoTracks.length > 0;
    const showVideoDebugOverlay = developerMode.value && videoDebugOverlay.value;
    const shouldPromptBeforeWatchingStreams = room
        ? !(room.is_direct && room.member_count === 2)
        : true;
    const watchedVideoStreamKeys = voice.watchedVideoStreamKeys;
    const focusedUserId = voice.focusedUserId;

    const { cols, rows } = computeGrid(visibleParticipants.length, voicePaneSize);

    function buildTileData(participant: CanonicalVoiceParticipant): TileData {
        const { userId: matrixUserId, identities } = participant;
        const member = findMember(
            matrixUserId,
            members,
            participantUserIds,
        );
        const raw = member?.display_name;
        const displayName = raw && raw.trim() ? raw.trim() : localPart(matrixUserId);
        const isLocal = isLocalParticipantIdentity(matrixUserId, myUserId);
        const participantStatus = deriveVoiceParticipantStatus({
            userId: matrixUserId,
            identities,
            isSelf: isLocal,
            hasLiveAudioContext: Boolean(voice.sessionId),
            connectionState: voice.isLoading ? "connecting" : "connected",
            session: voice.sessionId
                ? {
                    participantUserIds,
                    participantMuteStates,
                    videoPublications,
                    audioPublications,
                    audioTracks,
                    nativeMedia: voice.nativeMedia,
                    isMuted: voice.isMuted,
                    isDeafened: voice.isDeafened,
                    isCameraSharing,
                    isScreenSharing,
                    localParticipantIdentity: voice.localParticipantIdentity,
                }
                : null,
            pendingLocalAudio: voice.isLoading
                ? { manualMuted: voice.pendingManualMuted, isDeafened: voice.pendingDeafened }
                : undefined,
            knownUserIds,
            localDeviceId: myProfile?.device_id ?? null,
        });
        const videoPublication = participantStatus.primaryVideoPublication;
        const videoTrack = selectParticipantVideoTrack(
            identities,
            videoTracks,
        );
        const participantAudioTracks = selectParticipantAudioTracks(
            identities,
            audioTracks,
        );
        const primaryIdentity =
            videoTrack?.participantIdentity
            ?? videoPublication?.participantIdentity
            ?? identities.find((id) => participantMuteStates[id] === false)
            ?? identities.find((id) => id.startsWith("@"))
            ?? identities[0]
            ?? matrixUserId;
        const streamKey = videoPublication ? videoStreamKey(roomId, videoPublication) : null;
        const isNativePublicationSubscribed = Boolean(
            voice.nativeMedia
            && videoPublication
            && voice.nativeMedia.participants.some(
                (entry) =>
                    !entry.local
                    && entry.identity === videoPublication.participantIdentity
                    && entry.publications.some(
                        (pub) =>
                            pub.id === videoPublication.trackSid
                            && pub.kind === "video"
                            && !pub.muted
                            && pub.subscription === "subscribed",
                    ),
            ),
        );
        const isWatched = Boolean(
            streamKey
            && (
                watchedVideoStreamKeys.includes(streamKey)
                || (!voice.hasExplicitWatchedState && isNativePublicationSubscribed)
            ),
        );
        const shouldAskToWatchStream = Boolean(
            videoPublication
            && !isLocal
            && !isWatched
            && (shouldPromptBeforeWatchingStreams || !videoTrack),
        );
        const canStopWatchingStream = Boolean(
            videoPublication
            && videoTrack
            && !isLocal
            && !shouldAskToWatchStream,
        );
        return {
            clientId,
            participantIdentity: primaryIdentity,
            participantIdentities: identities,
            nativeSessionId: voice.nativeSession ? voice.sessionId : null,
            voiceSessionId: voice.sessionId,
            roomId,
            userId: member?.user_id ?? participantUserIds[primaryIdentity] ?? (isLocal ? myUserId : null),
            displayName,
            avatarUrl: member?.avatar_url ?? null,
            isSpeaking: identities.some((id) => activeSpeakers.includes(id)),
            isLocal,
            isMuted: participantStatus.isMuted,
            isDeafened: participantStatus.isDeafened,
            liveMediaKind: participantStatus.liveMediaKind,
            hasCaptureAudio: participantStatus.hasCaptureAudio,
            videoPublication,
            videoTrack,
            audioTracks: participantAudioTracks,
            shouldAskToWatchStream,
            canStopWatchingStream,
            onWatchStream: () => {
                if (!videoPublication) return;
                void watchRemoteVideoTrack(
                    videoPublication.participantIdentity,
                    videoPublication.trackSid,
                ).catch(() => undefined);
            },
            onStopWatchingStream: () => {
                if (!videoPublication) return;
                handleStopWatchingStream(videoPublication);
            },
        };
    }

    function handleTileClick(userId: string) {
        setFocusedUserId(focusedUserId === userId ? null : userId);
    }

    // Focused user must still be a participant; fall back to grid if they left
    const resolvedFocusParticipant = focusedUserId
        ? (visibleParticipants.find((entry) => entry.userId === focusedUserId) ?? null)
        : null;
    const resolvedFocus = resolvedFocusParticipant?.userId ?? null;
    const focusedTileData = resolvedFocusParticipant
        ? buildTileData(resolvedFocusParticipant)
        : null;
    const focusedStopWatchingStream =
        focusedTileData?.canStopWatchingStream && focusedTileData.videoPublication
            ? focusedTileData.videoPublication
            : null;

    function handleStopWatchingStream(
        stream: VoiceVideoPublication,
        options: { clearFocus?: boolean } = {},
    ) {
        void stopWatchingRemoteVideoTrack(
            stream.participantIdentity,
            stream.trackSid,
        ).catch(() => undefined);
        if (options.clearFocus) setFocusedUserId(null);
    }

    function handleStopWatchingFocusedStream() {
        if (!focusedStopWatchingStream) return;
        handleStopWatchingStream(focusedStopWatchingStream, { clearFocus: true });
    }

    const renderVoiceStage = () => {
        if (!voice.sessionId && !voice.isLoading) {
            return (
                <div className="absolute inset-0 flex flex-col bg-background">
                    <PreJoinView
                        roomName={roomName}
                        clientId={clientId}
                        roomId={roomId}
                        isLoading={voice.isLoading}
                        error={voice.joinError}
                        canJoinVoice={canJoinVoice}
                        participants={previewParticipants}
                        isReplaced={isReplaced}
                        replacementAction={replacement.action}
                        replacementPreviewStatus={replacement.previewStatus}
                        onRetryReplacementPreview={replacement.retryPreview}
                    />
                </div>
            );
        }

        if (resolvedFocus) {
            return (
                <div className="absolute inset-0 flex flex-col gap-2 p-3 pb-17">
                    <div className="min-h-0 flex-1 overflow-hidden rounded-2xl">
                        {focusedTileData && (
                            <ParticipantTile
                                {...focusedTileData}
                                avatarSize={gridAvatarSize(1)}
                                showVideoDebugOverlay={showVideoDebugOverlay}
                                showStopWatchingOverlay={false}
                                onClick={() => setFocusedUserId(null)}
                            />
                        )}
                    </div>

                    <div className="flex shrink-0 items-center justify-center gap-2 overflow-x-auto py-1">
                        {visibleParticipants.map((participant) => {
                            const tile = buildTileData(participant);
                            return (
                                <StripTile
                                    key={participant.userId}
                                    {...tile}
                                    isFocused={participant.userId === resolvedFocus}
                                    onClick={() => handleTileClick(participant.userId)}
                                />
                            );
                        })}
                    </div>
                </div>
            );
        }

        return (
            <div
                className="absolute inset-0 gap-0.5"
                style={{
                    display: "grid",
                    gridTemplateColumns: `repeat(${cols * 2}, 1fr)`,
                    gridTemplateRows: `repeat(${rows}, 1fr)`,
                }}
            >
                {visibleParticipants.map((participant, index) => {
                    const tile = buildTileData(participant);
                    const position = gridTilePosition(
                        index,
                        visibleParticipants.length,
                        cols,
                    );
                    const avoidStageControlOverlay = gridTileOverlapsStageControls(
                        position,
                        cols,
                        rows,
                        voicePaneSize.width,
                    );
                    return (
                        <div
                            key={participant.userId}
                            className="min-h-0 min-w-0 overflow-hidden"
                            style={{
                                gridColumn: `${position.columnStart} / span 2`,
                                gridRow: position.row,
                            }}
                        >
                            <ParticipantTile
                                {...tile}
                                avatarSize={gridAvatarSize(cols)}
                                showVideoDebugOverlay={showVideoDebugOverlay}
                                showStopWatchingOverlay
                                avoidStageControlOverlay={avoidStageControlOverlay}
                                hasStageMediaError={Boolean(mediaError)}
                                onClick={() => handleTileClick(participant.userId)}
                            />
                        </div>
                    );
                })}
            </div>
        );
    };

    const showActiveCallUpgradeBanner = Boolean((voice.sessionId || voice.isLoading) && isReplaced);

    return (
        <div className="flex h-full min-w-0 flex-1">
            {/* ── Voice pane — `group` drives all hover reveals ── */}
            <div className="flex min-w-64 flex-1 flex-col overflow-hidden bg-background">
                {showActiveCallUpgradeBanner && (
                    <RoomUpgradeBanner replacementAction={replacement.action} />
                )}
                <div
                    ref={voicePaneRef}
                    className="group relative min-h-0 flex-1 overflow-hidden bg-background"
                >

                    <UserMenuRoomContext.Provider value={roomId}>
                        {renderVoiceStage()}
                    </UserMenuRoomContext.Provider>
                    {voice.isLoading && (
                        <div
                            className="pointer-events-none absolute left-1/2 top-4 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border border-warning/30 bg-background/90 px-3 py-1.5 text-sm font-medium text-warning-foreground shadow-lg backdrop-blur"
                            aria-live="polite"
                        >
                            <Loader2
                                className="h-4 w-4 animate-spin motion-reduce:animate-none"
                                aria-hidden="true"
                            />
                            {t("voice.status.connecting", { defaultValue: "Voice connecting" })}
                        </div>
                    )}
                    <ScreenSharePerformanceNotice
                        sessionId={voice.sessionId}
                        isScreenSharing={isScreenSharing}
                        suppressed={voice.isLoading}
                        onOpenSettings={() => setScreenShareDialogOpen(true)}
                    />
                    <VoiceRoomHeaderOverlay
                        roomName={roomName}
                        e2eeEnabled={voice.e2eeEnabled}
                        developerModeEnabled={developerMode.value}
                        hasVideoTracks={hasVideoTracks}
                        videoDebugEnabled={videoDebugOverlay.value}
                        videoDebugLoading={videoDebugOverlay.isLoading}
                        chatAvailable={chatContent !== undefined}
                        showChat={showChat}
                        onOpenRoomSettings={onOpenRoomSettings ? () => onOpenRoomSettings(roomId) : undefined}
                        onToggleVideoDebug={() => {
                            void videoDebugOverlay.setValue(!videoDebugOverlay.value);
                        }}
                        onToggleChat={() => setShowChat((value) => !value)}
                    />
                    {(voice.sessionId || voice.isLoading) && (
                        <VoiceRoomControlOverlay
                            clientId={clientId}
                            roomId={roomId}
                            canPublishData={voice.nativeMedia?.can_publish_data ?? true}
                            soundboardPolicy={voice.nativeMedia?.soundboard_policy ?? null}
                            hasNonMsc4577Peers={voice.nativeMedia?.has_non_msc4577_peers ?? false}
                            connectionPending={voice.isLoading}
                            mediaError={mediaError}
                            localMuted={localMuted}
                            isDeafened={isDeafened}
                            isScreenSharing={isScreenSharing}
                            isScreenSharingPending={isScreenSharingPending}
                            isCameraSharing={isCameraSharing}
                            isCameraSharingPending={isCameraSharingPending}
                            focusedStopWatchingStream={focusedStopWatchingStream}
                            onToggleMute={toggleMute}
                            onToggleDeafen={toggleDeafen}
                            onToggleScreenShare={() => setScreenShareDialogOpen(true)}
                            onChangeScreenShareSettings={() => setScreenShareDialogOpen(true)}
                            onOpenVoiceSettings={onOpenVoiceSettings}
                            onStopScreenShare={() => void setScreenSharing(false)}
                            onToggleCamera={() => {
                                void setCameraSharing(!isCameraSharing);
                            }}
                            onLeave={leaveVoiceCall}
                            onStopWatchingFocusedStream={handleStopWatchingFocusedStream}
                        />
                    )}
                </div>
            </div>

            {/* ── Chat panel ── */}
            {chatContent !== undefined && (
                <div
                    className={
                        showChat
                            ? "relative flex min-w-0 w-[var(--panel-size,21.25rem)] max-w-[55%] shrink-0 flex-col border-l border-border"
                            : "relative flex w-0 shrink-0 flex-col overflow-visible"
                    }
                >
                    {showChat && (
                        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                            {typeof chatContent === "function"
                                ? chatContent({ onClose: () => setShowChat(false) })
                                : chatContent}
                        </div>
                    )}
                    <PanelResizeHandle
                        edge="left"
                        min={288}
                        max={560}
                        maxParentFraction={0.55}
                        storageKey="layout.voiceChatWidth"
                        collapsed={!showChat}
                        onCollapse={() => setShowChat(false)}
                        onExpand={() => setShowChat(true)}
                        className={showChat ? undefined : "-left-2 w-2 justify-end"}
                        label={showChat
                            ? t("voice.room.resizeChatPanel", {
                                defaultValue: "Resize voice chat panel",
                            })
                            : t("voice.room.expandChatPanel", {
                                defaultValue: "Expand voice chat panel",
                            })}
                    />
                </div>
            )}

            <ScreenShareDialog
                open={screenShareDialogOpen}
                nativeCapture={canUseNativeScreenShareForSession(voice.nativeSession)}
                nativeSessionId={voice.sessionId ?? undefined}
                isScreenSharing={isScreenSharing}
                onOpenChange={setScreenShareDialogOpen}
                onStart={async (options, signal) => {
                    signal.throwIfAborted();
                    if (isScreenSharing && !options.replace) {
                        await setScreenSharing(false, { signal });
                    }
                    signal.throwIfAborted();
                    await setScreenSharing(true, { ...options, signal });
                }}
            />
        </div>
    );
}
