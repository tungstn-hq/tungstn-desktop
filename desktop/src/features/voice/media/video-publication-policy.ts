import type { VideoCodec } from "livekit-client";
import type { VoiceVideoCodecPlan } from "../codecs/codec-capabilities";

export interface VoiceVideoPublicationContext {
  requestedCodec: VideoCodec | null;
  codecPlan: VoiceVideoCodecPlan | null;
}

export interface VoiceVideoPublicationDecision {
  codec: VideoCodec;
  codecPlan: VoiceVideoCodecPlan | null;
  reason: "local-capability" | "sdk-baseline";
}

export interface VoiceVideoPublicationRule {
  resolve(
    context: VoiceVideoPublicationContext,
  ): VoiceVideoPublicationDecision | null;
}

export class OrderedVoiceVideoPublicationPolicy {
  constructor(private readonly rules: readonly VoiceVideoPublicationRule[]) {}

  resolve(
    context: VoiceVideoPublicationContext,
  ): VoiceVideoPublicationDecision {
    for (const rule of this.rules) {
      const decision = rule.resolve(context);
      if (decision) return decision;
    }
    return {
      codec: "vp8",
      codecPlan: null,
      reason: "sdk-baseline",
    };
  }
}

const localCapabilityRule: VoiceVideoPublicationRule = {
  resolve: (context) => {
    if (!context.requestedCodec) return null;
    const codecPlan =
      context.codecPlan?.codec === context.requestedCodec
        ? context.codecPlan
        : null;
    return {
      codec: context.requestedCodec,
      codecPlan,
      reason: "local-capability",
    };
  },
};

export const voiceVideoPublicationPolicy =
  new OrderedVoiceVideoPublicationPolicy([localCapabilityRule]);
