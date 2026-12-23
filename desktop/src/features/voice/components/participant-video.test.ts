import { describe, expect, it } from "vitest";
import { Track } from "livekit-client";
import type { VoiceAudioTrack, VoiceVideoTrack } from "../state/voice-store";
import type { BrowserVoiceVideoTrack } from "../model/voice-types";
import {
  areParticipantVideoPropsEqual,
  type ParticipantVideoProps,
} from "./participant-video";

function nativeTrack(trackSid = "screen-1"): VoiceVideoTrack {
  return {
    frameSourceId: "screen-share-preview",
    local: true,
    native: true,
    participantIdentity: "@me:example.org:DEVICE",
    source: Track.Source.ScreenShare,
    trackSid,
  };
}

function props(
  track: VoiceVideoTrack,
  overrides: Partial<ParticipantVideoProps> = {},
): ParticipantVideoProps {
  return {
    audioTracks: [],
    compact: false,
    isLocal: true,
    showDebugOverlay: false,
    track,
    ...overrides,
  };
}

describe("ParticipantVideo media lifetime", () => {
  it("treats equivalent native track projections as one presentation", () => {
    expect(areParticipantVideoPropsEqual(
      props(nativeTrack()),
      props(nativeTrack()),
    )).toBe(true);
    expect(areParticipantVideoPropsEqual(
      props(nativeTrack()),
      props(nativeTrack("screen-2")),
    )).toBe(false);
  });

  it("keys browser presentation by the attached media track", () => {
    const mediaTrack = {} as BrowserVoiceVideoTrack["track"];
    const first: BrowserVoiceVideoTrack = {
      native: false,
      participantIdentity: "@alice:example.org:DEVICE",
      source: Track.Source.ScreenShare,
      trackSid: "screen-1",
      track: mediaTrack,
    };
    const equivalent: BrowserVoiceVideoTrack = { ...first };
    const replacement: BrowserVoiceVideoTrack = {
      ...first,
      track: {} as typeof mediaTrack,
    };

    expect(areParticipantVideoPropsEqual(props(first), props(equivalent))).toBe(true);
    expect(areParticipantVideoPropsEqual(props(first), props(replacement))).toBe(false);
  });

  it("ignores audio diagnostics while hidden and observes them while visible", () => {
    const firstAudio = [{
      participantIdentity: "@alice:example.org:DEVICE",
      source: "microphone",
      trackSid: "audio-1",
      track: {},
    }] as VoiceAudioTrack[];
    const secondAudio = [{
      ...firstAudio[0],
      track: {},
    }] as VoiceAudioTrack[];

    expect(areParticipantVideoPropsEqual(
      props(nativeTrack(), { audioTracks: firstAudio }),
      props(nativeTrack(), { audioTracks: secondAudio }),
    )).toBe(true);
    expect(areParticipantVideoPropsEqual(
      props(nativeTrack(), { audioTracks: firstAudio, showDebugOverlay: true }),
      props(nativeTrack(), { audioTracks: secondAudio, showDebugOverlay: true }),
    )).toBe(false);
  });
});
