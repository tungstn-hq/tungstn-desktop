import { useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { toast } from "sonner";
import { AvatarInteractionTrigger } from "@/components/avatar-motion";
import { Button } from "@/components/ui/button";
import { sidebarItemStackClassName } from "@/components/ui/sidebar-item-styles";
import { cn } from "@/lib/utils";
import type { RoomSummary } from "@/core/types";
import { useRoomPermissions } from "@/features/permissions";
import {
    ParticipantContextMenu,
    actorFromPowerLevels,
    assignableTags,
    canActorManageTarget,
    memberEffectivePowerLevel,
    useRoomPowerLevelTags,
    type ParticipantRoleChangeContext,
    type VoiceParticipantMenuContext,
} from "@/features/room-members";
import { useUserInfoPopover } from "@/features/user-info-popover";
import {
    SoundboardAvatarToast,
    soundboardAudioEngine,
    useSoundboardAudioPreferenceStore,
} from "@/features/soundboard";
import {
    applyRemoteParticipantAudioPreference,
    resolveLocalVoiceAudioState,
    resolveParticipantCaptureAudioSourceKind,
    selectNativeParticipantSpeaking,
    selectRemoteParticipantAudioPreference,
    selectRemoteParticipantCaptureAudioPreference,
    useNativeMediaRuntimeStore,
    useRemoteParticipantAudioPreferenceStore,
    useVoiceStore,
    VoiceParticipantAvatar,
    VoiceParticipantStatusIndicators,
} from "@/features/voice";
import type { VoiceSidebarParticipant } from "../room-list/use-voice-participants";

function VoiceSidebarParticipantStatus({
    participant,
    isLocallyMuted = false,
}: {
    participant: VoiceSidebarParticipant;
    isLocallyMuted?: boolean;
}) {
    const { t } = useTranslation();

    if (participant.connectionState === "connecting") {
        return (
            <span className="inline-flex shrink-0 items-center gap-1.5">
                <VoiceParticipantStatusIndicators
                    isMuted={participant.isMuted}
                    isDeafened={participant.isDeafened}
                    showLiveBadge={false}
                    size="md"
                />
                <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-warning-foreground">
                    <Loader2
                        className="h-3 w-3 animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                    />
                    {t("voice.status.connectingShort", { defaultValue: "Connecting" })}
                </span>
            </span>
        );
    }

    if (!participant.hasLiveAudioContext) return null;

    return (
        <VoiceParticipantStatusIndicators
            isMuted={participant.isMuted}
            isLocallyMuted={isLocallyMuted}
            isDeafened={participant.isDeafened}
            isLive={participant.isLive}
            liveMediaKind={participant.liveMediaKind}
            size="md"
        />
    );
}

function VoiceSidebarParticipantRow({
    roleChange,
    ownUserId,
    participant,
    room,
}: {
    roleChange?: ParticipantRoleChangeContext;
    ownUserId: string | null;
    participant: VoiceSidebarParticipant;
    room: RoomSummary;
}) {
    const { t } = useTranslation();
    const { open: openPopover } = useUserInfoPopover();
    const [selfVoiceActionPending, setSelfVoiceActionPending] = useState(false);
    const selfVoiceActionPendingRef = useRef(false);
    const activeSession = useVoiceStore(useShallow((state) => {
        if (
            !participant.hasLiveAudioContext
            || state.joinState.status !== "success"
            || state.joinState.data.roomId !== room.room_id
        ) {
            return null;
        }
        const localAudio = resolveLocalVoiceAudioState(state.joinState.data);
        const session = state.joinState.data;
        const captureAudioSourceKind = participant.isSelf
            ? null
            : (participant.captureAudioSourceKind
                ?? resolveParticipantCaptureAudioSourceKind({
                    userId: participant.userId,
                    identities: participant.participantIdentities,
                    isSelf: false,
                    session,
                }));
        const hasCaptureAudio = Boolean(participant.hasCaptureAudio) || captureAudioSourceKind !== null;
        return {
            sessionId: session.sessionId,
            roomId: session.roomId,
            native: Boolean(session.nativeMedia),
            isMuted: localAudio.isMuted,
            isDeafened: localAudio.isDeafened,
            hasCaptureAudio,
            captureAudioSourceKind,
        };
    }));
    const nativeSpeaking = useNativeMediaRuntimeStore((state) =>
        activeSession?.native
            ? participant.participantIdentities.some((identity) =>
                selectNativeParticipantSpeaking(
                    state,
                    activeSession.sessionId,
                    identity,
                )
            )
            : false
    );
    const setVolumePercent = useRemoteParticipantAudioPreferenceStore(
        (state) => state.setVolumePercent,
    );
    const setRemoteMuted = useRemoteParticipantAudioPreferenceStore((state) => state.setMuted);
    const setCaptureVolumePercent = useRemoteParticipantAudioPreferenceStore(
        (state) => state.setCaptureVolumePercent,
    );
    const setCaptureMuted = useRemoteParticipantAudioPreferenceStore(
        (state) => state.setCaptureMuted,
    );
    const preference = useRemoteParticipantAudioPreferenceStore((state) =>
        selectRemoteParticipantAudioPreference(state, room.client_id, participant.userId),
    );
    const capturePreference = useRemoteParticipantAudioPreferenceStore((state) =>
        selectRemoteParticipantCaptureAudioPreference(state, room.client_id, participant.userId),
    );
    const soundboardMuted = useSoundboardAudioPreferenceStore((state) =>
        state.isSenderMuted(room.client_id, participant.userId),
    );
    const setSoundboardSenderMuted = useSoundboardAudioPreferenceStore(
        (state) => state.setSenderMuted,
    );
    const name = participant.member.display_name?.trim() || participant.userId;
    const applyRemotePreference = () => {
        applyRemoteParticipantAudioPreference(
            room.client_id,
            participant.userId,
            participant.participantIdentities,
        );
    };
    const runSelfVoiceAction = async (action: () => Promise<void>) => {
        if (selfVoiceActionPendingRef.current) return;
        selfVoiceActionPendingRef.current = true;
        setSelfVoiceActionPending(true);
        try {
            await action();
        } catch (error) {
            toast.error(error instanceof Error ? error.message : String(error));
        } finally {
            selfVoiceActionPendingRef.current = false;
            setSelfVoiceActionPending(false);
        }
    };
    let voice: VoiceParticipantMenuContext | undefined;

    if (participant.hasLiveAudioContext && activeSession) {
        if (participant.isSelf) {
            voice = {
                kind: "self",
                available: true,
                disabled: selfVoiceActionPending,
                muted: activeSession.isMuted,
                deafened: activeSession.isDeafened,
                setMuted: (muted) => {
                    void runSelfVoiceAction(() => useVoiceStore.getState().setMuted(muted));
                },
                setDeafened: (deafened) => {
                    void runSelfVoiceAction(() => useVoiceStore.getState().setDeafened(deafened));
                },
            };
        } else {
            voice = {
                kind: "remote",
                available: true,
                muted: preference.muted,
                volumePercent: preference.volumePercent,
                setMuted: (muted) => {
                    setRemoteMuted(room.client_id, participant.userId, muted);
                    applyRemotePreference();
                },
                setVolumePercent: (volumePercent) => {
                    setVolumePercent(room.client_id, participant.userId, volumePercent);
                    applyRemotePreference();
                },
                soundboardMuted,
                onSetSoundboardMuted: (muted) => {
                    setSoundboardSenderMuted(room.client_id, participant.userId, muted);
                    if (muted) {
                        soundboardAudioEngine.stopSender(participant.userId);
                    }
                },
                captureAudio: activeSession.hasCaptureAudio
                    ? {
                        available: true,
                        muted: capturePreference.muted,
                        volumePercent: capturePreference.volumePercent,
                        sourceKind: activeSession.captureAudioSourceKind,
                        setMuted: (muted) => {
                            setCaptureMuted(room.client_id, participant.userId, muted);
                            applyRemotePreference();
                        },
                        setVolumePercent: (volumePercent) => {
                            setCaptureVolumePercent(room.client_id, participant.userId, volumePercent);
                            applyRemotePreference();
                        },
                    }
                    : undefined,
            };
        }
    }

    const rowButton = (
        <AvatarInteractionTrigger>
            <Button
                type="button"
                variant="sidebar"
                className="h-8 min-w-0 w-full justify-start gap-2 overflow-hidden px-2 text-left text-sm font-normal text-muted-foreground"
                aria-label={t("voice.participants.profile", {
                    defaultValue: "View profile for {{name}}",
                    name,
                })}
                onClick={(event) => {
                    event.stopPropagation();
                    openPopover(
                        participant.userId,
                        room.client_id,
                        event.currentTarget.getBoundingClientRect(),
                        room.room_id,
                    );
                }}
                onContextMenu={(event) => event.stopPropagation()}
            >
                <VoiceParticipantAvatar
                    clientId={room.client_id}
                    userId={participant.userId}
                    displayName={name}
                    avatarUrl={participant.member.avatar_url}
                    isSpeaking={activeSession?.native ? nativeSpeaking : participant.isSpeaking}
                    avatarSize="sm"
                    ringStrength="compact"
                />
                <span className="min-w-0 flex-1 truncate">{name}</span>
                {activeSession !== null && activeSession.roomId === room.room_id && (
                    <SoundboardAvatarToast
                        clientId={room.client_id}
                        senderUserId={participant.userId}
                        senderIdentities={participant.participantIdentities}
                        sessionId={activeSession.sessionId}
                        roomId={room.room_id}
                        variant="compact"
                    />
                )}
                <VoiceSidebarParticipantStatus
                    participant={participant}
                    isLocallyMuted={!participant.isSelf && participant.hasLiveAudioContext && preference.muted}
                />
            </Button>
        </AvatarInteractionTrigger>
    );

    return (
        <ParticipantContextMenu
            target={{
                clientId: room.client_id,
                userId: participant.userId,
                displayName: name,
                ownUserId,
                roleChange,
            }}
            voice={voice}
        >
            {rowButton}
        </ParticipantContextMenu>
    );
}

export function VoiceSidebarParticipantList({
    ownUserId,
    participants,
    room,
}: {
    ownUserId: string | null;
    participants: readonly VoiceSidebarParticipant[];
    room: RoomSummary;
}) {
    const permissions = useRoomPermissions(room.client_id, room.room_id);
    const canChangeRole = permissions.status === "ready"
        && permissions.value.can_change_roles;
    const { ctx, powerLevels } = useRoomPowerLevelTags(room.client_id, room.room_id, {
        enabled: canChangeRole && participants.length > 0,
    });
    const actor = useMemo(
        () => (powerLevels ? actorFromPowerLevels(powerLevels) : null),
        [powerLevels],
    );

    return (
        <div
            data-slot="voice-sidebar-participants"
            className={cn(
                "ml-9 mr-2 mt-1 pb-1.5 group-data-[collapsible=icon]/sidebar:hidden",
                sidebarItemStackClassName,
            )}
        >
            {participants.map((participant) => {
                let roleChange: ParticipantRoleChangeContext | undefined;
                if (canChangeRole && !participant.isSelf && actor) {
                    const target = memberEffectivePowerLevel(participant.member, powerLevels);
                    if (
                        target.level !== null
                        && canActorManageTarget({ userId: participant.userId, ...target }, actor)
                    ) {
                        const options = assignableTags(ctx, actor, target.level);
                        if (options.length > 0) {
                            roleChange = {
                                roomId: room.room_id,
                                currentLevel: target.level,
                                actorLevel: actor.level,
                                actorIsCreator: actor.isCreator,
                                options,
                            };
                        }
                    }
                }
                return (
                    <VoiceSidebarParticipantRow
                        key={participant.userId}
                        room={room}
                        participant={participant}
                        ownUserId={ownUserId}
                        roleChange={roleChange}
                    />
                );
            })}
        </div>
    );
}
