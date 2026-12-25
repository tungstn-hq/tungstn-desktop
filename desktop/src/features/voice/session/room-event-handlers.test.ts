import { afterEach, describe, expect, it, vi } from "vitest";
import { RoomEvent, Track, type Participant, type Room } from "livekit-client";
import { registerVoiceRoomEventHandlers } from "./room-event-handlers";
import type { VoiceSession, VoiceState } from "../model/voice-types";
import * as remoteAudioPlayback from "../media/remote-audio-playback";

class FakeRoom {
  handlers = new Map<string, (...args: unknown[]) => void>();
  localParticipant = participant("@me:example.org");
  remoteParticipants = new Map<string, Participant>();

  on(event: string, handler: (...args: unknown[]) => void) {
    this.handlers.set(event, handler);
    return this;
  }

  emit(event: string, ...args: unknown[]) {
    this.handlers.get(event)?.(...args);
  }
}

function participant(identity: string): Participant {
  return {
    identity,
    videoTrackPublications: new Map(),
    audioTrackPublications: new Map(),
  } as unknown as Participant;
}

function baseSession(overrides: Partial<VoiceSession> = {}): VoiceSession {
  return {
    sessionId: "session-1",
    roomId: "!room:example.org",
    clientId: "client-1",
    liveKitServerUrl: "wss://livekit.example.org",
    isMuted: false,
    isDeafened: false,
    isPushToTalkEnabled: false,
    isPushToTalkActive: false,
    isTransmitting: true,
    e2eeRequired: false,
    e2eeEnabled: false,
    e2eeSetup: false,
    e2eeKeyId: null,
    e2eeAuthority: null,
    e2eeVerificationRequired: false,
    e2eeError: null,
    participants: ["@me:example.org"],
    participantUserIds: {},
    activeSpeakers: [],
    participantMuteStates: {},
    isCameraSharing: false,
    isCameraSharingPending: false,
    isScreenSharing: false,
    isScreenSharingPending: false,
    mediaError: null,
    videoPublications: [],
    videoTracks: [],
    audioTracks: [],
    ...overrides,
  };
}

function setupRoomHandlers(
  options: Partial<
    Parameters<typeof registerVoiceRoomEventHandlers>[0]
  > = {},
) {
  const room = new FakeRoom();
  let joinState: VoiceState["joinState"] = {
    status: "success",
    data: baseSession(),
  };
  const callbacks = {
    clearOutgoingRing: vi.fn(),
    leaveIfDirectRoomEmpty: vi.fn(),
    hasBufferedParticipantKey: vi.fn(() => false),
    applyParticipantKey: vi.fn(async () => true),
    recoverParticipantMedia: vi.fn(),
    onRoomDisconnected: vi.fn(),
  };

  registerVoiceRoomEventHandlers({
    room: room as unknown as Room,
    roomId: "!room:example.org",
    sessionId: "session-1",
    e2eeRequired: false,
    loadParticipantMemberships: vi.fn(async () => []),
    getJoinState: () => joinState,
    setJoinState: (nextJoinState) => {
      joinState = nextJoinState;
    },
    ...callbacks,
    ...options,
  });

  return {
    room,
    callbacks,
    getJoinState: () => joinState,
    setJoinState: (nextJoinState: VoiceState["joinState"]) => {
      joinState = nextJoinState;
    },
  };
}

describe("registerVoiceRoomEventHandlers", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("refreshes participants, identity mappings, and keys when a participant connects", async () => {
    const playbackContextSpy = vi.spyOn(remoteAudioPlayback, "setRemoteAudioPlaybackContext");
    const liveKitIdentity = "anonymized-livekit-identity";
    const { room, callbacks, getJoinState } = setupRoomHandlers({
      loadParticipantMemberships: vi.fn(async () => [{
        user_id: "@alice:example.org",
        device_id: "DEVICE",
        member_id: "member-1",
        participant_identity_hints: [liveKitIdentity],
      }]),
    });
    const remote = participant(liveKitIdentity);
    room.remoteParticipants.set(remote.identity, remote);

    room.emit(RoomEvent.ParticipantConnected, remote);

    expect(callbacks.clearOutgoingRing).toHaveBeenCalledOnce();
    expect(callbacks.applyParticipantKey).toHaveBeenCalledWith(
      remote.identity,
      "session-1",
    );
    await vi.waitFor(() => {
      expect(getJoinState()).toMatchObject({
        status: "success",
        data: {
          participants: ["@me:example.org", liveKitIdentity],
          participantUserIds: {
            [liveKitIdentity]: "@alice:example.org",
          },
        },
      });
    });
    expect(playbackContextSpy).toHaveBeenCalledWith("client-1", {
      [liveKitIdentity]: "@alice:example.org",
    });
  });

  it("retries unresolved identities and refreshes them again after reconnect", async () => {
    vi.useFakeTimers();
    const playbackContextSpy = vi.spyOn(remoteAudioPlayback, "setRemoteAudioPlaybackContext");
    const liveKitIdentity = "late-livekit-identity";
    const membership = {
      user_id: "@alice:example.org",
      device_id: "DEVICE",
      member_id: "member-1",
      participant_identity_hints: [liveKitIdentity],
    };
    const loadParticipantMemberships = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValue([membership]);
    const { room, getJoinState } = setupRoomHandlers({
      loadParticipantMemberships,
    });
    const remote = participant(liveKitIdentity);
    room.remoteParticipants.set(remote.identity, remote);

    room.emit(RoomEvent.ParticipantConnected, remote);
    await vi.advanceTimersByTimeAsync(0);
    expect(loadParticipantMemberships).toHaveBeenCalledTimes(1);
    expect(getJoinState()).toMatchObject({
      status: "success",
      data: { participantUserIds: {} },
    });

    await vi.advanceTimersByTimeAsync(500);
    expect(getJoinState()).toMatchObject({
      status: "success",
      data: {
        participantUserIds: {
          [liveKitIdentity]: "@alice:example.org",
        },
      },
    });
    expect(playbackContextSpy).toHaveBeenLastCalledWith("client-1", {
      [liveKitIdentity]: "@alice:example.org",
    });

    playbackContextSpy.mockClear();
    room.emit(RoomEvent.Reconnected);
    await vi.advanceTimersByTimeAsync(0);
    expect(loadParticipantMemberships).toHaveBeenCalledTimes(3);
    expect(playbackContextSpy).toHaveBeenCalledWith("client-1", {
      [liveKitIdentity]: "@alice:example.org",
    });
  });

  it("updates active speakers and audio mute state in the session", () => {
    const { room, getJoinState } = setupRoomHandlers();
    const remote = participant("@alice:example.org");

    room.emit(RoomEvent.ActiveSpeakersChanged, [remote]);
    room.emit(
      RoomEvent.TrackMuted,
      {
        kind: Track.Kind.Audio,
        source: Track.Source.Microphone,
        isMuted: true,
      },
      remote,
    );

    expect(getJoinState()).toMatchObject({
      status: "success",
      data: {
        activeSpeakers: ["@alice:example.org"],
        participantMuteStates: { "@alice:example.org": true },
      },
    });
  });

  it("recovers media when an encrypted track is published with a buffered key that cannot be applied", async () => {
    const callbacks = {
      hasBufferedParticipantKey: vi.fn(() => true),
      applyParticipantKey: vi.fn(async () => false),
      recoverParticipantMedia: vi.fn(),
    };
    const { room } = setupRoomHandlers({
      e2eeRequired: true,
      ...callbacks,
    });
    const remote = participant("@alice:example.org");

    room.emit(
      RoomEvent.TrackPublished,
      {
        trackSid: "TR_REMOTE",
        kind: Track.Kind.Video,
        source: Track.Source.Camera,
      },
      remote,
    );
    await Promise.resolve();

    expect(callbacks.hasBufferedParticipantKey).toHaveBeenCalledWith(
      remote.identity,
      "session-1",
    );
    expect(callbacks.applyParticipantKey).toHaveBeenCalledWith(
      remote.identity,
      "session-1",
    );
    expect(callbacks.recoverParticipantMedia).toHaveBeenCalledWith(
      remote.identity,
      "session-1",
    );
  });

  it("delegates direct-call empty-room and disconnected handling", () => {
    const { room, callbacks } = setupRoomHandlers();
    const remote = participant("@alice:example.org");

    room.emit(RoomEvent.ParticipantDisconnected, remote);
    room.emit(RoomEvent.Disconnected);

    expect(callbacks.leaveIfDirectRoomEmpty).toHaveBeenCalledOnce();
    expect(callbacks.onRoomDisconnected).toHaveBeenCalledOnce();
  });

  it("forwards suppressed stream keys to media reconciliation and prunes them once unsubscribed", () => {
    const streamKey = "!room:example.org:@alice:example.org:TR_SCREEN";
    const suppressed = new Set([streamKey]);
    const videoPub = {
      trackSid: "TR_SCREEN",
      kind: Track.Kind.Video,
      source: Track.Source.ScreenShare,
      isMuted: false,
      isSubscribed: true,
      track: { kind: Track.Kind.Video },
    };
    const remote = {
      identity: "@alice:example.org",
      videoTrackPublications: new Map([["TR_SCREEN", videoPub]]),
      audioTrackPublications: new Map(),
    };
    const { room, getJoinState } = setupRoomHandlers({
      getSuppressedStreamKeys: () => suppressed,
    });
    room.remoteParticipants.set(remote.identity, remote as never);

    // While still subscribed in LiveKit during async unsubscribe, suppression prevents re-adding.
    room.emit(RoomEvent.TrackUnmuted, videoPub, remote);
    let state = getJoinState();
    expect(state.status).toBe("success");
    if (state.status === "success") {
      expect(state.data.watchedVideoStreamKeys).toEqual([]);
    }
    expect(suppressed.has(streamKey)).toBe(true);

    // Once TrackUnsubscribed clears subscription, the suppressed entry is pruned.
    videoPub.isSubscribed = false;
    room.emit(RoomEvent.TrackUnsubscribed, videoPub.track, videoPub, remote);
    expect(suppressed.size).toBe(0);

    // Later re-subscribing the same stream is no longer suppressed.
    videoPub.isSubscribed = true;
    room.emit(RoomEvent.TrackSubscribed, videoPub.track, videoPub, remote);
    state = getJoinState();
    expect(state.status).toBe("success");
    if (state.status === "success") {
      expect(state.data.watchedVideoStreamKeys).toEqual([streamKey]);
    }
  });
});
