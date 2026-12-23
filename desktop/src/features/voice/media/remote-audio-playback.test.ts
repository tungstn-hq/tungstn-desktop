// @vitest-environment happy-dom

import type {
  Participant,
  RemoteTrack,
  RemoteTrackPublication,
} from "livekit-client";
import { Track } from "livekit-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyRemoteAudioOutputDeviceToElements,
  applyRemoteParticipantAudioPreference,
  attachRemoteAudioTrack,
  detachRemoteAudioTrack,
  releaseRemoteAudioElements,
  setRemoteAudioPlaybackContext,
} from "./remote-audio-playback";
import { useRemoteParticipantAudioPreferenceStore } from "../state/remote-participant-audio-preferences";

const audioDeviceMocks = vi.hoisted(() => ({
  applyAudioOutputDeviceToMediaElement: vi.fn(async () => true),
}));

vi.mock("@/shared/audio-device-service", () => ({
  applyAudioOutputDeviceToMediaElement:
    audioDeviceMocks.applyAudioOutputDeviceToMediaElement,
}));

function createAudioElement(): HTMLAudioElement {
  const element = document.createElement("audio");
  Object.defineProperty(element, "play", {
    configurable: true,
    value: vi.fn(async () => undefined),
  });
  Object.defineProperty(element, "pause", {
    configurable: true,
    value: vi.fn(),
  });
  return element;
}

function createRemoteAudioTrack(
  element = createAudioElement(),
): RemoteTrack {
  return {
    kind: Track.Kind.Audio,
    attach: vi.fn(() => element),
    detach: vi.fn(),
  } as unknown as RemoteTrack;
}

function createRemoteAudioPublication(
  track: RemoteTrack,
  trackSid = "audio-track",
  source: Track.Source = Track.Source.Microphone,
): RemoteTrackPublication {
  return {
    kind: Track.Kind.Audio,
    source,
    trackSid,
    trackName: "",
    mimeType: null,
    isMuted: false,
    isEnabled: true,
    isSubscribed: true,
    isEncrypted: false,
    subscriptionStatus: null,
    permissionStatus: null,
    track,
  } as unknown as RemoteTrackPublication;
}

function participant(identity: string): Participant {
  return { identity } as unknown as Participant;
}

describe("remote audio playback", () => {
  beforeEach(() => {
    audioDeviceMocks.applyAudioOutputDeviceToMediaElement.mockClear();
    useRemoteParticipantAudioPreferenceStore.setState({
      preferencesByAccount: {},
      capturePreferencesByAccount: {},
      hasHydrated: false,
    });
  });

  afterEach(() => {
    releaseRemoteAudioElements();
    useRemoteParticipantAudioPreferenceStore.setState({
      preferencesByAccount: {},
      capturePreferencesByAccount: {},
      hasHydrated: true,
    });
    document.body.innerHTML = "";
  });

  it("attaches remote audio tracks to hidden playback elements", () => {
    const element = createAudioElement();
    const track = createRemoteAudioTrack(element);
    const publication = createRemoteAudioPublication(track);

    attachRemoteAudioTrack(track, publication, participant("remote-user"));

    expect(track.attach).toHaveBeenCalledOnce();
    expect(element.isConnected).toBe(true);
    expect(element.autoplay).toBe(true);
    expect(element.getAttribute("playsinline")).toBe("true");
    expect(element.dataset.voiceParticipant).toBe("remote-user");
    expect(element.dataset.voiceTrackSid).toBe("audio-track");
    expect(element.style.display).toBe("none");
  });

  it("does not duplicate existing remote audio elements", () => {
    const track = createRemoteAudioTrack();
    const publication = createRemoteAudioPublication(track);
    const remoteParticipant = participant("remote-user");

    attachRemoteAudioTrack(track, publication, remoteParticipant);
    attachRemoteAudioTrack(track, publication, remoteParticipant);

    expect(track.attach).toHaveBeenCalledOnce();
    expect(document.querySelectorAll("audio")).toHaveLength(1);
  });

  it("detaches and removes remote audio elements without deleting preferences", () => {
    const element = createAudioElement();
    const track = createRemoteAudioTrack(element);
    const publication = createRemoteAudioPublication(track);
    const remoteParticipant = participant("remote-user");
    useRemoteParticipantAudioPreferenceStore.getState().setMuted(
      "client-1",
      "@alice:example.com",
      true,
    );
    attachRemoteAudioTrack(track, publication, remoteParticipant);

    detachRemoteAudioTrack(publication, remoteParticipant);

    expect(track.detach).toHaveBeenCalledWith(element);
    expect(element.pause).toHaveBeenCalled();
    expect(element.isConnected).toBe(false);
    expect(
      useRemoteParticipantAudioPreferenceStore.getState()
        .preferencesByAccount["client-1"]?.["@alice:example.com"]?.muted,
    ).toBe(true);
  });

  it("applies a persisted preference before a newly attached track plays", () => {
    useRemoteParticipantAudioPreferenceStore.getState().setVolumePercent(
      "client-1",
      "@alice:example.com",
      36,
    );
    useRemoteParticipantAudioPreferenceStore.getState().setMuted(
      "client-1",
      "@alice:example.com",
      true,
    );
    setRemoteAudioPlaybackContext("client-1", {
      "alice-device": "@alice:example.com",
    });
    const element = createAudioElement();
    const track = createRemoteAudioTrack(element);

    attachRemoteAudioTrack(
      track,
      createRemoteAudioPublication(track),
      participant("alice-device"),
    );

    expect(element.volume).toBe(0.36);
    expect(element.muted).toBe(true);
  });

  it("reapplies a saved preference when late identity resolution becomes available", () => {
    useRemoteParticipantAudioPreferenceStore.getState().setVolumePercent(
      "client-1",
      "@alice:example.com",
      31,
    );
    useRemoteParticipantAudioPreferenceStore.getState().setMuted(
      "client-1",
      "@alice:example.com",
      true,
    );
    const element = createAudioElement();
    const track = createRemoteAudioTrack(element);
    attachRemoteAudioTrack(
      track,
      createRemoteAudioPublication(track),
      participant("late-alice-device"),
    );
    expect(element.volume).toBe(1);
    expect(element.muted).toBe(false);

    setRemoteAudioPlaybackContext("client-1", {
      "late-alice-device": "@alice:example.com",
    });

    expect(element.volume).toBe(0.31);
    expect(element.muted).toBe(true);
  });

  it("reapplies preferences after persisted state hydrates", () => {
    setRemoteAudioPlaybackContext("client-1", {
      "alice-device": "@alice:example.com",
    });
    const element = createAudioElement();
    const track = createRemoteAudioTrack(element);
    attachRemoteAudioTrack(
      track,
      createRemoteAudioPublication(track),
      participant("alice-device"),
    );

    useRemoteParticipantAudioPreferenceStore.setState({
      preferencesByAccount: {
        "client-1": {
          "@alice:example.com": { volumePercent: 58, muted: true },
        },
      },
      hasHydrated: true,
    });

    expect(element.volume).toBe(0.58);
    expect(element.muted).toBe(true);
  });

  it("applies changes to every track and identity for one MXID", () => {
    setRemoteAudioPlaybackContext("client-1", {
      "alice-device-a": "@alice:example.com",
      "alice-device-b": "@alice:example.com",
    });
    const firstElement = createAudioElement();
    const secondElement = createAudioElement();
    const firstTrack = createRemoteAudioTrack(firstElement);
    const secondTrack = createRemoteAudioTrack(secondElement);
    attachRemoteAudioTrack(
      firstTrack,
      createRemoteAudioPublication(firstTrack, "audio-a"),
      participant("alice-device-a"),
    );
    attachRemoteAudioTrack(
      secondTrack,
      createRemoteAudioPublication(secondTrack, "audio-b"),
      participant("alice-device-b"),
    );

    useRemoteParticipantAudioPreferenceStore.getState().setVolumePercent(
      "client-1",
      "@alice:example.com",
      24,
    );
    useRemoteParticipantAudioPreferenceStore.getState().setMuted(
      "client-1",
      "@alice:example.com",
      true,
    );
    applyRemoteParticipantAudioPreference(
      "client-1",
      "@alice:example.com",
      ["alice-device-a", "alice-device-b"],
    );

    expect(firstElement.volume).toBe(0.24);
    expect(secondElement.volume).toBe(0.24);
    expect(firstElement.muted).toBe(true);
    expect(secondElement.muted).toBe(true);

    useRemoteParticipantAudioPreferenceStore.getState().setMuted(
      "client-1",
      "@alice:example.com",
      false,
    );
    expect(firstElement.muted).toBe(false);
    expect(secondElement.muted).toBe(false);
    expect(firstElement.volume).toBe(0.24);
    expect(secondElement.volume).toBe(0.24);
  });

  it("applies output-device changes to every current remote element", async () => {
    const firstTrack = createRemoteAudioTrack();
    const secondTrack = createRemoteAudioTrack();
    attachRemoteAudioTrack(
      firstTrack,
      createRemoteAudioPublication(firstTrack, "audio-a"),
      participant("alice-device"),
    );
    attachRemoteAudioTrack(
      secondTrack,
      createRemoteAudioPublication(secondTrack, "audio-b"),
      participant("bob-device"),
    );
    const elements = Array.from(document.querySelectorAll("audio"));
    audioDeviceMocks.applyAudioOutputDeviceToMediaElement.mockClear();

    await expect(applyRemoteAudioOutputDeviceToElements("speaker-2"))
      .resolves.toEqual([]);

    expect(audioDeviceMocks.applyAudioOutputDeviceToMediaElement).toHaveBeenCalledTimes(2);
    for (const element of elements) {
      expect(audioDeviceMocks.applyAudioOutputDeviceToMediaElement)
        .toHaveBeenCalledWith(element, "speaker-2");
    }
  });

  it("restores preferences on a resubscribed track and releases every element", () => {
    useRemoteParticipantAudioPreferenceStore.getState().setVolumePercent(
      "client-1",
      "@alice:example.com",
      46,
    );
    setRemoteAudioPlaybackContext("client-1", {
      "alice-device": "@alice:example.com",
    });
    const firstElement = createAudioElement();
    const firstTrack = createRemoteAudioTrack(firstElement);
    const firstPublication = createRemoteAudioPublication(firstTrack, "audio-a");
    const remoteParticipant = participant("alice-device");
    attachRemoteAudioTrack(firstTrack, firstPublication, remoteParticipant);
    detachRemoteAudioTrack(firstPublication, remoteParticipant);

    const resubscribedElement = createAudioElement();
    const resubscribedTrack = createRemoteAudioTrack(resubscribedElement);
    attachRemoteAudioTrack(
      resubscribedTrack,
      createRemoteAudioPublication(resubscribedTrack, "audio-b"),
      remoteParticipant,
    );
    const secondElement = createAudioElement();
    const secondTrack = createRemoteAudioTrack(secondElement);
    attachRemoteAudioTrack(
      secondTrack,
      createRemoteAudioPublication(secondTrack, "audio-c"),
      participant("alice-device-2"),
    );

    expect(resubscribedElement.volume).toBe(0.46);
    releaseRemoteAudioElements();
    expect(document.querySelectorAll("audio")).toHaveLength(0);
    expect(resubscribedElement.pause).toHaveBeenCalled();
    expect(secondElement.pause).toHaveBeenCalled();
  });

  it("applies independent voice and capture-device audio preferences per track source", () => {
    setRemoteAudioPlaybackContext("client-1", {
      "alice-device": "@alice:example.com",
    });
    const micElement = createAudioElement();
    const screenAudioElement = createAudioElement();
    const cameraAudioElement = createAudioElement();
    const micTrack = createRemoteAudioTrack(micElement);
    const screenAudioTrack = createRemoteAudioTrack(screenAudioElement);
    const cameraAudioTrack = createRemoteAudioTrack(cameraAudioElement);

    attachRemoteAudioTrack(
      micTrack,
      createRemoteAudioPublication(micTrack, "mic-track", Track.Source.Microphone),
      participant("alice-device"),
    );
    attachRemoteAudioTrack(
      screenAudioTrack,
      createRemoteAudioPublication(
        screenAudioTrack,
        "screen-audio-track",
        Track.Source.ScreenShareAudio,
      ),
      participant("alice-device"),
    );
    attachRemoteAudioTrack(
      cameraAudioTrack,
      createRemoteAudioPublication(
        cameraAudioTrack,
        "camera-audio-track",
        Track.Source.Camera,
      ),
      participant("alice-device"),
    );

    const prefs = useRemoteParticipantAudioPreferenceStore.getState();
    prefs.setVolumePercent("client-1", "@alice:example.com", 72);
    prefs.setCaptureVolumePercent("client-1", "@alice:example.com", 28);
    prefs.setCaptureMuted("client-1", "@alice:example.com", true);

    expect(micElement.volume).toBe(0.72);
    expect(micElement.muted).toBe(false);
    expect(screenAudioElement.volume).toBe(0.28);
    expect(screenAudioElement.muted).toBe(true);
    expect(cameraAudioElement.volume).toBe(0.28);
    expect(cameraAudioElement.muted).toBe(true);

    prefs.setMuted("client-1", "@alice:example.com", true);
    prefs.setCaptureMuted("client-1", "@alice:example.com", false);

    expect(micElement.muted).toBe(true);
    expect(screenAudioElement.muted).toBe(false);
    expect(cameraAudioElement.muted).toBe(false);
  });
});
