import { afterEach, describe, expect, it, vi } from "vitest";
import { ParticipantEvent, type Room } from "livekit-client";
import type { VoiceVideoCodecPlan } from "./codec-capabilities";
import { VoiceCodecPreferenceController } from "./codec-preference-controller";

const originalRtpSender = globalThis.RTCRtpSender;

function setVideoCapabilities(codecs: RTCRtpCodec[]): void {
  Object.defineProperty(globalThis, "RTCRtpSender", {
    configurable: true,
    value: {
      getCapabilities: vi.fn((kind: string) =>
        kind === "video" ? { codecs } : null,
      ),
    },
  });
}

function fakeRoom(sender: RTCRtpSender) {
  const handlers = new Map<string, (sender: RTCRtpSender, track: unknown) => void>();
  const setCodecPreferences = vi.fn();
  const room = {
    localParticipant: {
      on: vi.fn(
        (
          event: string,
          handler: (sender: RTCRtpSender, track: unknown) => void,
        ) => {
          handlers.set(event, handler);
          return room;
        },
      ),
    },
    engine: {
      pcManager: {
        publisher: {
          getTransceivers: () => [{ sender, setCodecPreferences }],
        },
      },
    },
  } as unknown as Room;
  return { room, handlers, setCodecPreferences };
}

describe("VoiceCodecPreferenceController", () => {
  afterEach(() => {
    Object.defineProperty(globalThis, "RTCRtpSender", {
      configurable: true,
      value: originalRtpSender,
    });
  });

  it("applies the detected video codec profile when LiveKit creates a sender", () => {
    const h264Hardware = {
      mimeType: "video/H264",
      clockRate: 90_000,
      sdpFmtpLine:
        "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640034",
    } as RTCRtpCodec;
    const rtx = { mimeType: "video/rtx", clockRate: 90_000 } as RTCRtpCodec;
    setVideoCapabilities([h264Hardware, rtx]);
    const sender = {} as RTCRtpSender;
    const { room, handlers, setCodecPreferences } = fakeRoom(sender);
    const plan: VoiceVideoCodecPlan = {
      codec: "h264",
      powerEfficient: true,
      codecPreferences: [h264Hardware],
    };
    const controller = new VoiceCodecPreferenceController();

    controller.setPlan(plan);
    controller.install(room);
    handlers.get(ParticipantEvent.LocalSenderCreated)?.(sender, {
      kind: "video",
      source: "screen_share",
      codec: "h264",
    });

    expect(setCodecPreferences).toHaveBeenCalledWith([h264Hardware, rtx]);
  });

  it("does not apply a plan to a different codec", () => {
    const h264 = {
      mimeType: "video/H264",
      clockRate: 90_000,
    } as RTCRtpCodec;
    setVideoCapabilities([h264]);
    const sender = {} as RTCRtpSender;
    const { room, handlers, setCodecPreferences } = fakeRoom(sender);
    const controller = new VoiceCodecPreferenceController();

    controller.setPlan({
      codec: "h264",
      powerEfficient: true,
      codecPreferences: [h264],
    });
    controller.install(room);
    handlers.get(ParticipantEvent.LocalSenderCreated)?.(sender, {
      kind: "video",
      codec: "vp8",
    });

    expect(setCodecPreferences).not.toHaveBeenCalled();
  });
});
