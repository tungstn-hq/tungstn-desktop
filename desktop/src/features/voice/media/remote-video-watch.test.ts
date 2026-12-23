import { describe, expect, it, vi } from "vitest";
import type {
  RemoteParticipant,
  RemoteTrackPublication,
  Room,
} from "livekit-client";
import { VoiceParticipantMediaRecovery } from "../e2ee/e2ee";
import { setRemoteVideoTrackWatchState } from "./remote-video-watch";

function remotePublication(trackSid = "TR_VIDEO"): RemoteTrackPublication {
  return {
    trackSid,
    setSubscribed: vi.fn(),
  } as unknown as RemoteTrackPublication;
}

function remoteParticipant(
  identity = "@alice:example.org:DEVICE",
  publication = remotePublication(),
): RemoteParticipant {
  return {
    identity,
    videoTrackPublications: new Map([[publication.trackSid, publication]]),
  } as unknown as RemoteParticipant;
}

function remoteRoom(participant: RemoteParticipant): Room {
  return {
    remoteParticipants: new Map([[participant.identity, participant]]),
    getParticipantByIdentity: vi.fn((identity: string) =>
      identity === participant.identity ? participant : undefined,
    ),
  } as unknown as Room;
}

describe("setRemoteVideoTrackWatchState", () => {
  it("marks a remote video as watched and subscribes the publication", () => {
    const mediaRecovery = new VoiceParticipantMediaRecovery();
    const watchedSpy = vi.spyOn(mediaRecovery, "markRemoteVideoTrackWatched");
    const publication = remotePublication();
    const participant = remoteParticipant("@alice:example.org:DEVICE", publication);
    const room = remoteRoom(participant);

    const updated = setRemoteVideoTrackWatchState({
      mediaRecovery,
      room,
      sessionId: "session-1",
      participantIdentity: participant.identity,
      trackSid: publication.trackSid,
      watched: true,
    });

    expect(updated).toBe(true);
    expect(watchedSpy).toHaveBeenCalledWith(
      "session-1",
      participant.identity,
      publication.trackSid,
    );
    expect(publication.setSubscribed).toHaveBeenCalledWith(true);
  });

  it("marks a remote video as unwatched and unsubscribes the publication", () => {
    const mediaRecovery = new VoiceParticipantMediaRecovery();
    const unwatchedSpy = vi.spyOn(
      mediaRecovery,
      "markRemoteVideoTrackUnwatched",
    );
    const publication = remotePublication();
    const participant = remoteParticipant("@alice:example.org:DEVICE", publication);
    const room = remoteRoom(participant);

    const updated = setRemoteVideoTrackWatchState({
      mediaRecovery,
      room,
      sessionId: "session-1",
      participantIdentity: participant.identity,
      trackSid: publication.trackSid,
      watched: false,
    });

    expect(updated).toBe(true);
    expect(unwatchedSpy).toHaveBeenCalledWith(
      "session-1",
      participant.identity,
      publication.trackSid,
    );
    expect(publication.setSubscribed).toHaveBeenCalledWith(false);
  });

  it("returns false when the remote publication is missing", () => {
    const mediaRecovery = new VoiceParticipantMediaRecovery();
    const participant = remoteParticipant();
    const room = remoteRoom(participant);

    const updated = setRemoteVideoTrackWatchState({
      mediaRecovery,
      room,
      sessionId: "session-1",
      participantIdentity: participant.identity,
      trackSid: "missing",
      watched: true,
    });

    expect(updated).toBe(false);
  });
});
