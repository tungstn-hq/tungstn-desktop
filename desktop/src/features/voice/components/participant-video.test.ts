// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Track } from "livekit-client";
import { useVoiceStore, type VoiceAudioTrack, type VoiceVideoTrack } from "../state/voice-store";
import type { BrowserVoiceVideoTrack, NativeVoiceVideoTrack } from "../model/voice-types";
import {
  areParticipantVideoPropsEqual,
  ParticipantVideo,
  type ParticipantVideoProps,
} from "./participant-video";

vi.mock("./native-local-video-preview", () => ({
  NativeLocalVideoPreview: vi.fn(({ paused }: { paused?: boolean }) =>
    createElement("canvas", { "data-mock-local-preview-paused": String(Boolean(paused)) }),
  ),
}));
vi.mock("./native-video-stats-overlay", () => ({
  useNativeVideoStatsForNerds: () => ({ onFramePresented: vi.fn(), overlay: null }),
}));
vi.mock("@/hooks/use-preference", async () => {
  const actual = await vi.importActual<typeof import("@/hooks/use-preference")>(
    "@/hooks/use-preference",
  );
  return {
    ...actual,
    usePreference: () => ({ value: true, setValue: vi.fn() }),
  };
});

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

describe("ParticipantVideo pause UX and hidden-window canvas hygiene", () => {
  let container: HTMLDivElement;
  let root: Root;
  let publishWindowVisible: ((visible: boolean) => void) | null = null;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    useVoiceStore.setState({ isLocalPreviewPaused: false });
    publishWindowVisible = null;
    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: {
        getWindowVisible: vi.fn(async () => true),
        onWindowVisibleChanged: vi.fn((callback: (visible: boolean) => void) => {
          publishWindowVisible = callback;
          return vi.fn();
        }),
        getWindowActive: vi.fn(async () => true),
        onWindowActiveChanged: vi.fn(() => vi.fn()),
      },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useVoiceStore.setState({ isLocalPreviewPaused: false });
    Reflect.deleteProperty(window, "electronAPI");
  });

  it("renders LocalPreviewSuspended with a Show preview button when manually paused, and keeps canvas mounted with paused=true when window is hidden", async () => {
    const localNativeTrack: NativeVoiceVideoTrack = {
      frameSourceId: "screen_share",
      local: true,
      native: true,
      participantIdentity: "@me:example.org:DEVICE",
      source: Track.Source.ScreenShare,
      trackSid: "screen-1",
    };

    await act(async () => {
      root.render(createElement(ParticipantVideo, props(localNativeTrack)));
      await Promise.resolve();
    });

    const initialCanvas = container.querySelector("canvas");
    expect(initialCanvas).not.toBeNull();
    expect(initialCanvas?.getAttribute("data-mock-local-preview-paused")).toBe("false");

    // Minimizing/hiding the window pauses the canvas in-place without unmounting it.
    await act(async () => publishWindowVisible?.(false));
    const hiddenCanvas = container.querySelector("canvas");
    expect(hiddenCanvas).not.toBeNull();
    expect(hiddenCanvas?.getAttribute("data-mock-local-preview-paused")).toBe("true");
    expect(container.querySelector('[data-local-video-preview-suspended="true"]')).toBeNull();

    // Restoring window resumes in-place.
    await act(async () => publishWindowVisible?.(true));
    expect(container.querySelector("canvas")?.getAttribute("data-mock-local-preview-paused")).toBe("false");

    // Manual pause renders LocalPreviewSuspended with a one-click "Show preview" button.
    await act(async () => {
      useVoiceStore.getState().setLocalPreviewPaused(true);
    });
    expect(container.querySelector("canvas")).toBeNull();
    expect(container.querySelector('[data-local-video-preview-suspended="true"]')).not.toBeNull();
    const showButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Show preview"));
    expect(showButton).toBeDefined();

    await act(async () => {
      showButton?.click();
    });
    expect(useVoiceStore.getState().isLocalPreviewPaused).toBe(false);
    expect(container.querySelector("canvas")).not.toBeNull();
  });
});
