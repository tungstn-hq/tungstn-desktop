import type { Room } from "livekit-client";
import { describe, expect, it, vi } from "vitest";
import { resolveLiveKitParticipantIdentity } from "./e2ee";

describe("LiveKit participant identity resolution", () => {
  it("resolves anonymized LiveKit identities from MatrixRTC aliases", () => {
    const participant = { identity: "anonymized-livekit-identity" };
    const remoteParticipants = new Map([
      [participant.identity, participant],
    ]);
    const room = {
      remoteParticipants,
      getParticipantByIdentity: vi.fn((identity: string) =>
        remoteParticipants.get(identity),
      ),
    } as unknown as Room;

    expect(
      resolveLiveKitParticipantIdentity(
        room,
        "@alice:example.org:DEVICE",
        [participant.identity],
      ),
    ).toBe(participant.identity);
  });
});
