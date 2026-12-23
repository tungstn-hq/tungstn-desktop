// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const playbackMocks = vi.hoisted(() => ({
  play: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn().mockResolvedValue(undefined),
  isActive: vi.fn().mockReturnValue(false),
}));

const platformAudioMocks = vi.hoisted(() => ({
  readNotificationAudioFileAsDataUrl: vi.fn(),
  selectNotificationAudioFile: vi.fn(),
}));

vi.mock("@/shared/audio-playback-service", () => ({
  getGlobalAudioPlaybackService: () => playbackMocks,
}));

vi.mock("@/core/platform/notification-files", () => ({
  readNotificationAudioFileAsDataUrl: platformAudioMocks.readNotificationAudioFileAsDataUrl,
  selectNotificationAudioFile: platformAudioMocks.selectNotificationAudioFile,
}));

import {
  makeCustomSoundValue,
  setNotificationAudioConfig,
} from "@/features/notifications";
import {
  startIncomingRingtone,
  startOutgoingDialTone,
  stopCallSounds,
  stopOutgoingDialTone,
} from "./call-sounds";

describe("call-sounds incoming & outgoing selection and fallback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setNotificationAudioConfig({
      enabled: true,
      onlyWhenUnfocused: false,
      volume: 0.75,
      messageSound: "notify:M_1",
      mentionSound: "notify:M_2",
      incomingCallSound: "ring:A",
      outgoingCallSound: "ring:B",
      suppressedByPresence: false,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("plays configured outgoingCallSound independently from incomingCallSound even when focused and onlyWhenUnfocused is true", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    setNotificationAudioConfig({
      onlyWhenUnfocused: true,
      incomingCallSound: "ring:A",
      outgoingCallSound: "ring:C",
    });

    await startIncomingRingtone();
    expect(playbackMocks.play).not.toHaveBeenCalled();

    await startOutgoingDialTone();
    expect(playbackMocks.play).toHaveBeenCalledTimes(1);
    expect(playbackMocks.play).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "call-outgoing:dial-tone",
        source: expect.stringMatching(/C\.ogg/),
        loop: true,
        volume: 0.75,
      }),
    );
  });

  it("falls back to ring:A / ring:B when a configured custom call audio file fails to resolve", async () => {
    const missingIncoming = makeCustomSoundValue(
      "11111111-2222-3333-4444-555555555555.ogg",
      "missing-in.ogg",
    );
    const missingOutgoing = makeCustomSoundValue(
      "66666666-7777-8888-9999-aaaaaaaaaaaa.wav",
      "missing-out.wav",
    );
    platformAudioMocks.readNotificationAudioFileAsDataUrl.mockResolvedValue(null);

    setNotificationAudioConfig({
      incomingCallSound: missingIncoming,
      outgoingCallSound: missingOutgoing,
    });

    await startIncomingRingtone();
    expect(playbackMocks.play).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "ring:A",
        source: expect.stringMatching(/A\.ogg/),
        loop: true,
      }),
    );

    playbackMocks.play.mockClear();

    await startOutgoingDialTone();
    expect(playbackMocks.play).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "call-outgoing:dial-tone",
        source: expect.stringMatching(/B\.ogg/),
        loop: true,
      }),
    );
  });

  it("does not start looping audio if stopped while custom audio IPC is still resolving", async () => {
    const customOutgoing = makeCustomSoundValue(
      "77777777-8888-9999-aaaa-bbbbbbbbbbbb.ogg",
      "slow-out.ogg",
    );
    const customIncoming = makeCustomSoundValue(
      "88888888-9999-aaaa-bbbb-cccccccccccc.ogg",
      "slow-in.ogg",
    );

    let resolveOutgoing!: (value: string | null) => void;
    platformAudioMocks.readNotificationAudioFileAsDataUrl.mockImplementationOnce(
      () => new Promise<string | null>((resolve) => {
        resolveOutgoing = resolve;
      }),
    );
    setNotificationAudioConfig({ outgoingCallSound: customOutgoing });

    const outgoingPromise = startOutgoingDialTone();
    stopOutgoingDialTone();
    resolveOutgoing("data:audio/ogg;base64,AAAA");
    await outgoingPromise;
    expect(playbackMocks.play).not.toHaveBeenCalled();

    let resolveIncoming!: (value: string | null) => void;
    platformAudioMocks.readNotificationAudioFileAsDataUrl.mockImplementationOnce(
      () => new Promise<string | null>((resolve) => {
        resolveIncoming = resolve;
      }),
    );
    setNotificationAudioConfig({ incomingCallSound: customIncoming });

    const incomingPromise = startIncomingRingtone();
    stopCallSounds();
    resolveIncoming("data:audio/ogg;base64,BBBB");
    await incomingPromise;
    expect(playbackMocks.play).not.toHaveBeenCalled();
  });
});
