import {
  MemberPresence,
  MemberRole,
  type MemberInfo,
  type UserProfile,
} from "@/core/types";
import {
  deriveVoiceParticipantStatus,
  resolveSessionLocalParticipantIdentity,
  type PendingLocalVoiceAudioState,
  type VoiceAudioPublication,
  type VoiceParticipantLiveMediaKind,
  type VoiceParticipantStatusSession,
  type VoiceSession,
  type VoiceState,
  type VoiceVideoPublication,
} from "@/features/voice";
import {
  groupVoiceParticipantsByUser,
  resolveCanonicalMatrixUserId,
} from "@/shared/matrix-participant-identity";

export type VoiceParticipantSession = VoiceParticipantStatusSession &
  Pick<VoiceSession, "activeSpeakers">;

export interface VoiceParticipantsState {
  joinedRoomId: string | null;
  joiningRoomId: string | null;
  localParticipantIdentity: string | null;
  participants: string[];
  participantUserIds: Record<string, string>;
  activeSpeakers: string[];
  participantMuteStates: Record<string, boolean>;
  videoPublications: VoiceVideoPublication[];
  audioPublications: VoiceAudioPublication[];
  isMuted: boolean;
  isDeafened: boolean;
  isCameraSharing: boolean;
  isScreenSharing: boolean;
  pendingManualMuted: boolean;
  pendingDeafened: boolean;
}

export type VoiceSidebarLiveMediaKind = VoiceParticipantLiveMediaKind;

export interface VoiceSidebarParticipant {
  member: MemberInfo;
  userId: string;
  participantIdentities: string[];
  isSelf: boolean;
  isSpeaking: boolean;
  isMuted: boolean;
  isDeafened: boolean;
  isLive: boolean;
  liveMediaKind?: VoiceSidebarLiveMediaKind | null;
  hasCaptureAudio?: boolean;
  captureAudioSourceKind?: VoiceSidebarLiveMediaKind | null;
  hasLiveAudioContext: boolean;
  connectionState?: "preview" | "connecting" | "connected";
}

function preferredDisplayName(...candidates: Array<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

function collectKnownUserIds(
  members: readonly MemberInfo[],
  myProfile: UserProfile | null,
): string[] {
  const known = members.map((entry) => entry.user_id);
  if (myProfile?.user_id && !known.includes(myProfile.user_id)) {
    known.push(myProfile.user_id);
  }
  return known;
}

function memberForParticipant(
  userId: string,
  members: readonly MemberInfo[],
  myProfile: UserProfile | null,
): MemberInfo {
  const member = members.find((entry) => entry.user_id === userId) ?? null;
  if (member) {
    if (myProfile?.user_id !== userId) return member;
    return {
      ...member,
      display_name: preferredDisplayName(member.display_name, myProfile.display_name),
      avatar_url: member.avatar_url ?? myProfile.avatar_url,
    };
  }

  if (myProfile?.user_id === userId) {
    return {
      user_id: userId,
      display_name: preferredDisplayName(myProfile.display_name),
      avatar_url: myProfile.avatar_url,
      role: MemberRole.Member,
      presence: MemberPresence.Unknown,
      power_level: null,
      is_creator: false,
    };
  }

  return {
    user_id: userId,
    display_name: null,
    avatar_url: null,
    role: MemberRole.Member,
    presence: MemberPresence.Unknown,
    power_level: null,
    is_creator: false,
  };
}

function resolveParticipantConnectionState({
  hasLiveAudioContext,
  isJoiningRoom,
  isSelf,
  override,
}: {
  hasLiveAudioContext: boolean;
  isJoiningRoom: boolean;
  isSelf: boolean;
  override?: VoiceSidebarParticipant["connectionState"];
}): NonNullable<VoiceSidebarParticipant["connectionState"]> {
  if (override) return override;
  if (hasLiveAudioContext) return "connected";
  if (isJoiningRoom && isSelf) return "connecting";
  return "preview";
}

export function deriveVoiceSidebarParticipants({
  participantIds,
  members,
  session,
  myProfile,
  hasLiveAudioContext,
  isJoiningRoom = false,
  pendingLocalAudio,
  connectionState,
}: {
  participantIds: readonly string[];
  members: readonly MemberInfo[];
  session: VoiceParticipantSession | null;
  myProfile: UserProfile | null;
  hasLiveAudioContext: boolean;
  isJoiningRoom?: boolean;
  pendingLocalAudio?: PendingLocalVoiceAudioState;
  connectionState?: VoiceSidebarParticipant["connectionState"];
}): VoiceSidebarParticipant[] {
  const participantUserIds = session?.participantUserIds ?? {};
  const knownUserIds = collectKnownUserIds(members, myProfile);
  const grouped = groupVoiceParticipantsByUser(
    participantIds,
    participantUserIds,
    knownUserIds,
  );

  const speakingUserIds = new Set(
    (session?.activeSpeakers ?? []).map((identity) =>
      resolveCanonicalMatrixUserId(identity, participantUserIds, knownUserIds),
    ),
  );

  return grouped.map(({ userId, identities }) => {
    const isSelf = myProfile?.user_id === userId;
    const participantConnectionState = resolveParticipantConnectionState({
      hasLiveAudioContext,
      isJoiningRoom,
      isSelf,
      override: connectionState,
    });
    const status = deriveVoiceParticipantStatus({
      userId,
      identities,
      isSelf,
      hasLiveAudioContext,
      connectionState: participantConnectionState,
      session,
      pendingLocalAudio,
      knownUserIds,
      localDeviceId: myProfile?.device_id ?? null,
    });

    return {
      member: memberForParticipant(userId, members, myProfile),
      userId,
      participantIdentities: hasLiveAudioContext ? identities : [],
      isSelf,
      isSpeaking: hasLiveAudioContext && speakingUserIds.has(userId),
      isMuted: status.isMuted,
      isDeafened: status.isDeafened,
      isLive: status.isLive,
      liveMediaKind: status.liveMediaKind,
      hasCaptureAudio: status.hasCaptureAudio,
      captureAudioSourceKind: status.captureAudioSourceKind,
      hasLiveAudioContext,
      connectionState: participantConnectionState,
    };
  });
}

const EMPTY_PARTICIPANTS: string[] = [];
const EMPTY_PARTICIPANT_USER_IDS: Record<string, string> = {};
const EMPTY_ACTIVE_SPEAKERS: string[] = [];
const EMPTY_PARTICIPANT_MUTE_STATES: Record<string, boolean> = {};
const EMPTY_VIDEO_PUBLICATIONS: VoiceVideoPublication[] = [];
const EMPTY_AUDIO_PUBLICATIONS: VoiceAudioPublication[] = [];

export function selectVoiceParticipantsState(
  state: Pick<VoiceState, "joinState">,
): VoiceParticipantsState {
  const joinState = state.joinState;
  const session = joinState.status === "success" ? joinState.data : null;
  const isLoading = joinState.status === "loading";
  return {
    joinedRoomId: session?.roomId ?? null,
    joiningRoomId: isLoading ? joinState.roomId : null,
    localParticipantIdentity: resolveSessionLocalParticipantIdentity(session),
    participants: session?.participants ?? EMPTY_PARTICIPANTS,
    participantUserIds: session?.participantUserIds ?? EMPTY_PARTICIPANT_USER_IDS,
    activeSpeakers: session?.nativeMedia
      ? EMPTY_ACTIVE_SPEAKERS
      : (session?.activeSpeakers ?? EMPTY_ACTIVE_SPEAKERS),
    participantMuteStates: session?.participantMuteStates ?? EMPTY_PARTICIPANT_MUTE_STATES,
    videoPublications: session?.videoPublications ?? EMPTY_VIDEO_PUBLICATIONS,
    audioPublications: session?.audioPublications ?? EMPTY_AUDIO_PUBLICATIONS,
    isMuted: session?.isMuted ?? false,
    isDeafened: session?.isDeafened ?? false,
    isCameraSharing: session?.isCameraSharing ?? false,
    isScreenSharing: session?.isScreenSharing ?? false,
    pendingManualMuted: isLoading ? joinState.manualMuted : false,
    pendingDeafened: isLoading ? joinState.isDeafened : false,
  };
}
