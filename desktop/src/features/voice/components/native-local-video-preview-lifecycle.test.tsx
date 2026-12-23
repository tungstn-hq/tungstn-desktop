// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Track } from "livekit-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setRoomVoiceScreenSharePreviewEnabled } from "@/core/bridge/voip";
import type { NativeVoiceVideoTrack } from "../model/voice-types";
import { NativeLocalVideoPreview } from "./native-local-video-preview";

vi.mock("@/core/bridge/voip", () => ({
  setRoomVoiceScreenSharePreviewEnabled: vi.fn(async () => undefined),
}));

class StubVideoDecoder {
  static instances: StubVideoDecoder[] = [];
  readonly close = vi.fn();
  readonly configure = vi.fn();
  readonly decode = vi.fn();
  decodeQueueSize = 0;

  constructor(_init: VideoDecoderInit) {
    StubVideoDecoder.instances.push(this);
  }
}

const track: NativeVoiceVideoTrack = {
  frameSourceId: "screen_share_lifecycle",
  local: true,
  native: true,
  participantIdentity: "local-participant",
  source: Track.Source.ScreenShare,
  trackSid: "screen-1",
};
const createPresenter = async () => null;

describe("native preview startup and resume", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    StubVideoDecoder.instances = [];
    vi.stubGlobal("VideoDecoder", StubVideoDecoder);
    vi.stubGlobal("EncodedVideoChunk", class {
      constructor(_init: EncodedVideoChunkInit) {}
    });
    vi.mocked(setRoomVoiceScreenSharePreviewEnabled).mockImplementation(async (_, enabled) => {
      if (!enabled) return;
      // A fast encoder can return the requested IDR immediately on resume.
      window.dispatchEvent(new MessageEvent("message", {
        source: window,
        data: {
          kind: "tungstn-encoded-video-frame",
          data: new ArrayBuffer(4),
          ended: false,
          keyFrame: true,
          localPreview: true,
          mimeType: "video/h264",
          rtpTimestamp: 1_500,
          ssrc: 0,
          trackId: track.frameSourceId,
        },
      }));
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("receives the resume keyframe after delayed presenter initialization", async () => {
    let ready: (value: null) => void = () => undefined;
    const pending = new Promise<null>((resolve) => { ready = resolve; });
    await act(async () => root.render(
      <NativeLocalVideoPreview sessionId="session-1" track={track} createPresenter={() => pending} />,
    ));
    expect(setRoomVoiceScreenSharePreviewEnabled).not.toHaveBeenCalled();

    await act(async () => ready(null));
    expect(setRoomVoiceScreenSharePreviewEnabled).toHaveBeenCalledWith("session-1", true);
    expect(StubVideoDecoder.instances).toHaveLength(1);
    expect(StubVideoDecoder.instances[0]?.decode).toHaveBeenCalledOnce();
  });

  it("does not resume a preview unmounted while its presenter initializes", async () => {
    let ready: (value: null) => void = () => undefined;
    const pending = new Promise<null>((resolve) => { ready = resolve; });
    await act(async () => root.render(
      <NativeLocalVideoPreview sessionId="session-1" track={track} createPresenter={() => pending} />,
    ));
    await act(async () => root.render(null));
    await act(async () => ready(null));
    expect(setRoomVoiceScreenSharePreviewEnabled).not.toHaveBeenCalled();
    expect(StubVideoDecoder.instances).toHaveLength(0);
  });

  it("requests a fresh decodable keyframe after each pause", async () => {
    for (let cycle = 0; cycle < 2; cycle += 1) {
      await act(async () => root.render(
        <NativeLocalVideoPreview sessionId="session-1" track={track} createPresenter={createPresenter} />,
      ));
      expect(StubVideoDecoder.instances).toHaveLength(cycle + 1);
      expect(StubVideoDecoder.instances[cycle]?.decode).toHaveBeenCalledOnce();
      await act(async () => root.render(null));
      expect(StubVideoDecoder.instances[cycle]?.close).toHaveBeenCalledOnce();
    }
    expect(vi.mocked(setRoomVoiceScreenSharePreviewEnabled).mock.calls).toEqual([
      ["session-1", true], ["session-1", false],
      ["session-1", true], ["session-1", false],
    ]);
  });

  it("keeps the stream enabled until its last preview consumer leaves", async () => {
    const first = <NativeLocalVideoPreview key="full" sessionId="session-1" track={track} createPresenter={createPresenter} />;
    const second = <NativeLocalVideoPreview key="compact" compact sessionId="session-1" track={track} createPresenter={createPresenter} />;
    await act(async () => root.render([first, second]));
    expect(setRoomVoiceScreenSharePreviewEnabled).toHaveBeenCalledOnce();
    await act(async () => root.render([second]));
    expect(setRoomVoiceScreenSharePreviewEnabled).toHaveBeenCalledOnce();
    expect(StubVideoDecoder.instances[0]?.close).not.toHaveBeenCalled();
    await act(async () => root.render(null));
    expect(setRoomVoiceScreenSharePreviewEnabled).toHaveBeenLastCalledWith("session-1", false);
    expect(StubVideoDecoder.instances[0]?.close).toHaveBeenCalledOnce();
  });
});
