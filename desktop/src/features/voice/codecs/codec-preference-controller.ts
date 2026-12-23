import { ParticipantEvent, type Room } from "livekit-client";
import type { VoiceVideoCodecPlan } from "./codec-capabilities";
import { resolveRtpCodecPreferences } from "./codec-rtp-preferences";
import { logVoiceDebug } from "../model/voice-debug";
import { getVoiceErrorMessage } from "../model/voice-errors";

interface LiveKitLocalVideoTrack {
  kind?: string;
  source?: string;
  codec?: string | null;
  mediaStreamTrack?: MediaStreamTrack;
}

interface LiveKitPublisherTransport {
  getTransceivers?: () => RTCRtpTransceiver[];
}

interface LiveKitRoomWithPublisherTransport {
  engine?: {
    pcManager?: {
      publisher?: LiveKitPublisherTransport;
    };
  };
}

export class VoiceCodecPreferenceController {
  private activePlan: VoiceVideoCodecPlan | null = null;
  private readonly installedRooms = new WeakSet<Room>();

  setPlan(plan: VoiceVideoCodecPlan | null): void {
    this.activePlan = plan;
  }

  install(room: Room): void {
    if (this.installedRooms.has(room)) return;
    this.installedRooms.add(room);
    room.localParticipant.on(
      ParticipantEvent.LocalSenderCreated,
      (sender, track) => this.apply(room, sender, track),
    );
  }

  private apply(room: Room, sender: RTCRtpSender, rawTrack: unknown): void {
    const track = rawTrack as LiveKitLocalVideoTrack | null;
    const mediaKind = track?.mediaStreamTrack?.kind ?? track?.kind;
    if (mediaKind !== "video") return;

    const plan = this.activePlan;
    if (!plan || plan.codecPreferences.length === 0) return;
    if (track?.codec && track.codec !== plan.codec) return;

    const transceiver = findSenderTransceiver(room, sender);
    if (!transceiver?.setCodecPreferences) return;
    const preferences = resolveRtpCodecPreferences(plan.codecPreferences);
    if (preferences.length === 0) return;

    try {
      transceiver.setCodecPreferences(preferences);
      logVoiceDebug("[voice] codec-preferences:applied", {
        source: track?.source ?? null,
        codec: plan.codec,
        powerEfficient: plan.powerEfficient,
        preferences: plan.codecPreferences,
      });
    } catch (error) {
      console.warn("[voice] codec-preferences:failed", {
        source: track?.source ?? null,
        codec: plan.codec,
        error: getVoiceErrorMessage(error),
      });
    }
  }
}

function findSenderTransceiver(
  room: Room,
  sender: RTCRtpSender,
): RTCRtpTransceiver | null {
  const publisher = (room as unknown as LiveKitRoomWithPublisherTransport)
    .engine?.pcManager?.publisher;
  return (
    publisher
      ?.getTransceivers?.()
      .find((transceiver) => transceiver.sender === sender) ?? null
  );
}
