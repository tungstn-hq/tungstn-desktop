// @vitest-environment happy-dom

import { describe, expect, it } from "vitest";
import {
  setPreferredAudioInputDeviceId,
  setPreferredAudioOutputDeviceId,
  SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
} from "@/shared/audio-device-service";
import {
  bridgeMocks,
  nativeJoinResult,
  setupVoiceStoreTest,
  settleAsyncWork,
} from "./voice-store-test-helpers";
import { useVoiceStore } from "./voice-store";

describe("voice-store native audio devices", () => {
  setupVoiceStoreTest();

  it("passes explicit native device IDs atomically with join", async () => {
    setPreferredAudioInputDeviceId("native-microphone");
    setPreferredAudioOutputDeviceId("native-speakers");
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());

    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");

    expect(bridgeMocks.joinRoomVoice).toHaveBeenCalledWith(
      "client-1",
      "!voice:example.org",
      expect.objectContaining({
        input_device_id: "native-microphone",
        output_device_id: "native-speakers",
      }),
      true,
      expect.any(Number),
    );
  });

  it("represents system defaults as absent native endpoint IDs", async () => {
    setPreferredAudioInputDeviceId(SYSTEM_DEFAULT_AUDIO_DEVICE_ID);
    setPreferredAudioOutputDeviceId(SYSTEM_DEFAULT_AUDIO_DEVICE_ID);
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());

    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");

    expect(bridgeMocks.joinRoomVoice).toHaveBeenCalledWith(
      "client-1",
      "!voice:example.org",
      expect.objectContaining({
        input_device_id: null,
        output_device_id: null,
      }),
      true,
      expect.any(Number),
    );
  });

  it("routes active settings changes to the native room actor", async () => {
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    bridgeMocks.switchRoomVoiceInputDevice.mockClear();
    bridgeMocks.switchRoomVoiceOutputDevice.mockClear();

    setPreferredAudioInputDeviceId("usb-microphone");
    setPreferredAudioOutputDeviceId("usb-headset");
    await settleAsyncWork();

    expect(bridgeMocks.switchRoomVoiceInputDevice).toHaveBeenCalledWith(
      "session-1",
      "usb-microphone",
    );
    expect(bridgeMocks.switchRoomVoiceOutputDevice).toHaveBeenCalledWith(
      "session-1",
      "usb-headset",
    );
  });

  it("routes a return to system defaults as a null native endpoint", async () => {
    setPreferredAudioInputDeviceId("usb-microphone");
    setPreferredAudioOutputDeviceId("usb-headset");
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    bridgeMocks.switchRoomVoiceInputDevice.mockClear();
    bridgeMocks.switchRoomVoiceOutputDevice.mockClear();

    setPreferredAudioInputDeviceId(SYSTEM_DEFAULT_AUDIO_DEVICE_ID);
    setPreferredAudioOutputDeviceId(SYSTEM_DEFAULT_AUDIO_DEVICE_ID);
    await settleAsyncWork();

    expect(bridgeMocks.switchRoomVoiceInputDevice).toHaveBeenCalledWith(
      "session-1",
      null,
    );
    expect(bridgeMocks.switchRoomVoiceOutputDevice).toHaveBeenCalledWith(
      "session-1",
      null,
    );
  });
});
