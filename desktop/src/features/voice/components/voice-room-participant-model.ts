import type { AvatarSize } from "@/components/ui/avatar";
import type { MemberInfo } from "@/core/types";
import {
    matchesMatrixUserIdentity,
    resolveParticipantUserId,
    type ParticipantUserIdMap,
} from "@/shared/matrix-participant-identity";
import type { VoiceParticipantLiveMediaKind } from "../model/voice-participant-status";
import type {
    VoiceAudioTrack,
    VoiceVideoPublication,
    VoiceVideoTrack,
} from "../state/voice-store";

/**
 * LiveKit participant identities in MatrixRTC are sometimes device-qualified:
 *   "@user:homeserver:DEVICE_ABC"
 * while MemberInfo.user_id is always the bare Matrix ID:
 *   "@user:homeserver"
 */
export function matchesParticipantIdentity(participantId: string, userId: string): boolean {
    return matchesMatrixUserIdentity(participantId, userId);
}

export function isLocalParticipantIdentity(participantId: string, myUserId: string | null): boolean {
    return !!myUserId && matchesParticipantIdentity(participantId, myUserId);
}

export function findMember(
    participantId: string,
    members: MemberInfo[],
    participantUserIds: ParticipantUserIdMap = {},
): MemberInfo | undefined {
    const userId = resolveParticipantUserId(participantId, participantUserIds);
    return members.find((member) => matchesParticipantIdentity(userId, member.user_id));
}

function identityMatches(
    target: string | readonly string[],
    candidate: string,
): boolean {
    return typeof target === "string"
        ? candidate === target
        : target.includes(candidate);
}

export function selectParticipantVideoTrack(
    participantId: string | readonly string[],
    tracks: VoiceVideoTrack[],
): VoiceVideoTrack | null {
    const participantTracks = tracks.filter(
        (track) => identityMatches(participantId, track.participantIdentity),
    );
    return (
        participantTracks.find((track) => track.source === "screen_share") ??
        participantTracks.find((track) => track.source === "camera") ??
        null
    );
}

export function selectParticipantVideoPublication(
    participantId: string | readonly string[],
    publications: VoiceVideoPublication[],
): VoiceVideoPublication | null {
    const participantPublications = publications.filter(
        (publication) => identityMatches(participantId, publication.participantIdentity),
    );
    return (
        participantPublications.find((publication) => publication.source === "screen_share") ??
        participantPublications.find((publication) => publication.source === "camera") ??
        null
    );
}

export function selectParticipantAudioTracks(
    participantId: string | readonly string[],
    tracks: VoiceAudioTrack[],
): VoiceAudioTrack[] {
    return tracks.filter((track) => identityMatches(participantId, track.participantIdentity));
}

export function videoStreamKey(roomId: string, stream: VoiceVideoPublication): string {
    return `${roomId}:${stream.participantIdentity}:${stream.trackSid}`;
}

export interface VoiceGridSize {
    width: number;
    height: number;
}

export interface VoiceGridLayout {
    cols: number;
    rows: number;
}

const VIDEO_TILE_ASPECT_RATIO = 16 / 9;
const GRID_GAP_PX = 2;
const STAGE_CONTROL_OVERLAP_HALF_WIDTH_PX = 236;

function fallbackGrid(count: number): VoiceGridLayout {
    if (count <= 1) return { cols: 1, rows: 1 };
    if (count === 2) return { cols: 2, rows: 1 };
    const cols = Math.ceil(Math.sqrt(count));
    return { cols, rows: Math.ceil(count / cols) };
}

function fittedVideoArea(tileWidth: number, tileHeight: number): number {
    const fittedWidth = Math.min(tileWidth, tileHeight * VIDEO_TILE_ASPECT_RATIO);
    const fittedHeight = Math.min(tileHeight, tileWidth / VIDEO_TILE_ASPECT_RATIO);
    return fittedWidth * fittedHeight;
}

export function computeGrid(count: number, size?: VoiceGridSize): VoiceGridLayout {
    if (count <= 1) return { cols: 1, rows: 1 };
    if (!size || size.width <= 0 || size.height <= 0) return fallbackGrid(count);

    let best = fallbackGrid(count);
    let bestArea = -1;
    for (let cols = 1; cols <= count; cols += 1) {
        const rows = Math.ceil(count / cols);
        const usableWidth = Math.max(0, size.width - GRID_GAP_PX * (cols - 1));
        const usableHeight = Math.max(0, size.height - GRID_GAP_PX * (rows - 1));
        const tileWidth = usableWidth / cols;
        const tileHeight = usableHeight / rows;
        const area = fittedVideoArea(tileWidth, tileHeight);

        if (area > bestArea) {
            best = { cols, rows };
            bestArea = area;
            continue;
        }
        if (area !== bestArea) continue;

        const emptySlots = cols * rows - count;
        const bestEmptySlots = best.cols * best.rows - count;
        if (emptySlots < bestEmptySlots) {
            best = { cols, rows };
            continue;
        }
        const prefersMoreColumns = size.width >= size.height && cols > best.cols;
        const prefersMoreRows = size.height > size.width && rows > best.rows;
        if (emptySlots === bestEmptySlots && (prefersMoreColumns || prefersMoreRows)) {
            best = { cols, rows };
        }
    }
    return best;
}

export function gridTilePosition(
    index: number,
    count: number,
    cols: number,
): { columnStart: number; row: number } {
    const row = Math.floor(index / cols) + 1;
    const rows = Math.ceil(count / cols);
    const itemsInLastRow = count % cols || cols;
    const itemsInRow = row === rows ? itemsInLastRow : cols;
    const centeringOffset = cols - itemsInRow;
    return {
        columnStart: centeringOffset + (index % cols) * 2 + 1,
        row,
    };
}

export function gridTileOverlapsStageControls(
    position: { columnStart: number; row: number },
    cols: number,
    rows: number,
    paneWidth: number,
): boolean {
    if (position.row !== rows || cols <= 0) return false;
    const tileCenterFraction = position.columnStart / (cols * 2);
    const centerDistanceFraction = Math.abs(tileCenterFraction - 0.5);
    if (centerDistanceFraction === 0) return true;
    if (paneWidth <= 0) return false;
    return centerDistanceFraction * paneWidth < STAGE_CONTROL_OVERLAP_HALF_WIDTH_PX;
}

/** Avatar size class for a grid tile, keyed on column count.
 *  Fewer columns = larger tiles = larger avatar. */
export function gridAvatarSize(cols: number): AvatarSize {
    if (cols <= 1) return "6xl";
    if (cols <= 2) return "5xl";
    return "3xl";
}

export interface TileData {
    clientId: string;
    participantIdentity: string;
    participantIdentities: string[];
    nativeSessionId: string | null;
    voiceSessionId?: string | null;
    roomId?: string | null;
    userId: string | null;
    displayName: string;
    avatarUrl: string | null;
    isSpeaking: boolean;
    isLocal: boolean;
    /** Whether this participant's microphone is muted (local or remote). */
    isMuted: boolean;
    /** Whether this participant is deafened (currently tracked for local self). */
    isDeafened: boolean;
    liveMediaKind: VoiceParticipantLiveMediaKind | null;
    hasCaptureAudio: boolean;
    videoPublication: VoiceVideoPublication | null;
    videoTrack: VoiceVideoTrack | null;
    audioTracks: VoiceAudioTrack[];
    shouldAskToWatchStream: boolean;
    canStopWatchingStream: boolean;
    onWatchStream: () => void;
    onStopWatchingStream: () => void;
}
