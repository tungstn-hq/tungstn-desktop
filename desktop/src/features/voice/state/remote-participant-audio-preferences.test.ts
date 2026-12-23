import { beforeEach, describe, expect, it } from "vitest";
import type { StateStorage } from "zustand/middleware";
import {
  createRemoteParticipantAudioPreferenceStore,
  remoteParticipantVolumeToMediaVolume,
  selectMutedRemoteParticipantCaptureAudioUserIds,
  selectRemoteParticipantAudioPreference,
  selectRemoteParticipantCaptureAudioPreference,
} from "./remote-participant-audio-preferences";

function memoryStorage(initial: Record<string, string> = {}): StateStorage {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (name) => values.get(name) ?? null,
    setItem: (name, value) => values.set(name, value),
    removeItem: (name) => values.delete(name),
  };
}

describe("remote participant audio preferences", () => {
  let storage: StateStorage;

  beforeEach(() => {
    storage = memoryStorage();
  });

  it("defaults to full volume and keeps account and MXID preferences isolated", () => {
    const store = createRemoteParticipantAudioPreferenceStore(storage);
    expect(selectRemoteParticipantAudioPreference(store.getState(), "client-a", "@alice:example.com"))
      .toEqual({ volumePercent: 100, muted: false });

    store.getState().setVolumePercent("client-a", "@alice:example.com", 35);
    store.getState().setMuted("client-a", "@bob:example.com", true);

    expect(selectRemoteParticipantAudioPreference(store.getState(), "client-a", "@alice:example.com"))
      .toEqual({ volumePercent: 35, muted: false });
    expect(selectRemoteParticipantAudioPreference(store.getState(), "client-a", "@bob:example.com"))
      .toEqual({ volumePercent: 100, muted: true });
    expect(selectRemoteParticipantAudioPreference(store.getState(), "client-b", "@alice:example.com"))
      .toEqual({ volumePercent: 100, muted: false });
  });

  it("clamps volume at the state boundary and normalizes it for media elements", () => {
    const store = createRemoteParticipantAudioPreferenceStore(storage);
    store.getState().setVolumePercent("client-a", "@alice:example.com", -20);
    expect(selectRemoteParticipantAudioPreference(store.getState(), "client-a", "@alice:example.com").volumePercent)
      .toBe(0);
    store.getState().setVolumePercent("client-a", "@alice:example.com", 140);
    expect(selectRemoteParticipantAudioPreference(store.getState(), "client-a", "@alice:example.com").volumePercent)
      .toBe(100);
    expect(remoteParticipantVolumeToMediaVolume(42)).toBe(0.42);
  });

  it("retains volume while muted and removes entries restored to defaults", () => {
    const store = createRemoteParticipantAudioPreferenceStore(storage);
    store.getState().setVolumePercent("client-a", "@alice:example.com", 27);
    store.getState().setMuted("client-a", "@alice:example.com", true);
    store.getState().setMuted("client-a", "@alice:example.com", false);
    expect(selectRemoteParticipantAudioPreference(store.getState(), "client-a", "@alice:example.com"))
      .toEqual({ volumePercent: 27, muted: false });
    store.getState().setVolumePercent("client-a", "@alice:example.com", 100);
    expect(store.getState().preferencesByAccount).toEqual({});
  });

  it("hydrates persisted state across store recreation", () => {
    const first = createRemoteParticipantAudioPreferenceStore(storage);
    first.getState().setVolumePercent("client-a", "@alice:example.com", 63);
    first.getState().setMuted("client-a", "@alice:example.com", true);

    const recreated = createRemoteParticipantAudioPreferenceStore(storage);
    expect(recreated.getState().hasHydrated).toBe(true);
    expect(selectRemoteParticipantAudioPreference(recreated.getState(), "client-a", "@alice:example.com"))
      .toEqual({ volumePercent: 63, muted: true });
  });

  it("migrates and sanitizes the legacy preference field", () => {
    const key = "voice-remote-participant-audio-preferences";
    storage = memoryStorage({
      [key]: JSON.stringify({
        version: 0,
        state: {
          preferences: {
            "client-a": {
              "@alice:example.com": { volumePercent: 250, muted: true },
            },
          },
        },
      }),
    });
    const store = createRemoteParticipantAudioPreferenceStore(storage);
    expect(selectRemoteParticipantAudioPreference(store.getState(), "client-a", "@alice:example.com"))
      .toEqual({ volumePercent: 100, muted: true });
    expect(selectRemoteParticipantCaptureAudioPreference(store.getState(), "client-a", "@alice:example.com"))
      .toEqual({ volumePercent: 100, muted: false });
  });

  it("stores, persists, clamps, and prunes capture-device audio preferences independently of voice preferences", () => {
    const first = createRemoteParticipantAudioPreferenceStore(storage);
    first.getState().setVolumePercent("client-a", "@alice:example.com", 40);
    first.getState().setCaptureVolumePercent("client-a", "@alice:example.com", 155);
    first.getState().setCaptureMuted("client-a", "@alice:example.com", true);
    first.getState().setCaptureVolumePercent("client-a", "@bob:example.com", -5);

    expect(selectRemoteParticipantAudioPreference(first.getState(), "client-a", "@alice:example.com"))
      .toEqual({ volumePercent: 40, muted: false });
    expect(selectRemoteParticipantCaptureAudioPreference(first.getState(), "client-a", "@alice:example.com"))
      .toEqual({ volumePercent: 100, muted: true });
    expect(selectRemoteParticipantCaptureAudioPreference(first.getState(), "client-a", "@bob:example.com"))
      .toEqual({ volumePercent: 0, muted: false });
    expect(selectMutedRemoteParticipantCaptureAudioUserIds(first.getState(), "client-a"))
      .toEqual(["@alice:example.com"]);

    const recreated = createRemoteParticipantAudioPreferenceStore(storage);
    expect(selectRemoteParticipantCaptureAudioPreference(recreated.getState(), "client-a", "@alice:example.com"))
      .toEqual({ volumePercent: 100, muted: true });
    expect(selectRemoteParticipantCaptureAudioPreference(recreated.getState(), "client-a", "@bob:example.com"))
      .toEqual({ volumePercent: 0, muted: false });

    recreated.getState().setCaptureMuted("client-a", "@alice:example.com", false);
    recreated.getState().setCaptureVolumePercent("client-a", "@bob:example.com", 100);
    expect(recreated.getState().capturePreferencesByAccount).toEqual({});
    expect(selectRemoteParticipantAudioPreference(recreated.getState(), "client-a", "@alice:example.com"))
      .toEqual({ volumePercent: 40, muted: false });
  });

  it("migrates v1 persisted state without capturePreferencesByAccount cleanly to v2", () => {
    const key = "voice-remote-participant-audio-preferences";
    storage = memoryStorage({
      [key]: JSON.stringify({
        version: 1,
        state: {
          preferencesByAccount: {
            "client-a": {
              "@alice:example.com": { volumePercent: 48, muted: true },
            },
          },
        },
      }),
    });

    const store = createRemoteParticipantAudioPreferenceStore(storage);
    expect(selectRemoteParticipantAudioPreference(store.getState(), "client-a", "@alice:example.com"))
      .toEqual({ volumePercent: 48, muted: true });
    expect(selectRemoteParticipantCaptureAudioPreference(store.getState(), "client-a", "@alice:example.com"))
      .toEqual({ volumePercent: 100, muted: false });
    expect(store.getState().capturePreferencesByAccount).toEqual({});
  });
});
