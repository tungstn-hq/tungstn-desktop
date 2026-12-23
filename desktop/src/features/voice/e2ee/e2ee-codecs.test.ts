import type { Room } from "livekit-client";
import { describe, expect, it } from "vitest";
import {
  getEnabledPublishVideoCodecs,
  restrictLiveKitPublishCodecsForE2ee,
} from "./e2ee-codecs";

function createLocalRoom(overrides: Record<string, unknown> = {}): Room {
  return {
    localParticipant: {
      identity: "@me:example.org:DEVICE",
      enabledPublishVideoCodecs: [],
      videoTrackPublications: new Map(),
      ...overrides,
    },
  } as unknown as Room;
}

describe("voice E2EE video codecs", () => {
  it("normalizes enabled LiveKit publish video codecs", () => {
    const room = createLocalRoom({
      enabledPublishVideoCodecs: [
        { mime: "video/H264" },
        { mime: "video/VP9" },
        { mime: "video/AV1" },
      ],
    });

    expect(getEnabledPublishVideoCodecs(room)).toEqual(
      new Set(["h264", "vp9"]),
    );
  });

  it("restricts E2EE publish codecs away from AV1 with a VP8 fallback", () => {
    const room = createLocalRoom({
      enabledPublishVideoCodecs: [{ mime: "video/AV1" }],
    });

    restrictLiveKitPublishCodecsForE2ee(room);

    expect(
      (
        room.localParticipant as unknown as {
          enabledPublishVideoCodecs: Array<{ mime: string }>;
        }
      ).enabledPublishVideoCodecs,
    ).toEqual([{ mime: "video/VP8" }]);
  });
});
