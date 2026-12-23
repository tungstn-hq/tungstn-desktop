import { describe, expect, it } from "vitest";
import type { StateStorage } from "zustand/middleware";
import {
  DEFAULT_SOUNDBOARD_MASTER_VOLUME,
  clampSoundboardMasterVolume,
  createSoundboardAudioPreferenceStore,
  soundboardMasterVolumeToScalar,
} from "./soundboard-audio-preferences";

function createMemoryStorage(): StateStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (name) => map.get(name) ?? null,
    setItem: (name, value) => {
      map.set(name, value);
    },
    removeItem: (name) => {
      map.delete(name);
    },
  };
}

describe("soundboard-audio-preferences", () => {
  it("clamps master volume to [0, 100] integers and converts to [0, 1] scalar", () => {
    expect(clampSoundboardMasterVolume(-15)).toBe(0);
    expect(clampSoundboardMasterVolume(140)).toBe(100);
    expect(clampSoundboardMasterVolume(42.6)).toBe(43);
    expect(clampSoundboardMasterVolume(Number.NaN)).toBe(
      DEFAULT_SOUNDBOARD_MASTER_VOLUME,
    );
    expect(soundboardMasterVolumeToScalar(50)).toBe(0.5);
    expect(soundboardMasterVolumeToScalar(0)).toBe(0);
  });

  it("manages master volume, mute toggle, per-sender mute pruning, and account cleanup", () => {
    const storage = createMemoryStorage();
    const store = createSoundboardAudioPreferenceStore(storage);

    expect(store.getState().masterVolume).toBe(100);
    expect(store.getState().isMuted).toBe(false);
    expect(store.getState().mutedSendersByAccount).toEqual({});

    store.getState().setMasterVolume(65);
    expect(store.getState().masterVolume).toBe(65);

    store.getState().toggleMuted();
    expect(store.getState().isMuted).toBe(true);
    store.getState().setMuted(false);
    expect(store.getState().isMuted).toBe(false);

    store.getState().setSenderMuted("acct-1", "@alice:example.org", true);
    store.getState().setSenderMuted("acct-1", "@bob:example.org", true);
    store.getState().setSenderMuted("acct-2", "@carol:example.org", true);
    expect(store.getState().isSenderMuted("acct-1", "@alice:example.org")).toBe(true);
    expect(store.getState().isSenderMuted("acct-1", "@bob:example.org")).toBe(true);

    // Unmuting prunes user entry; unmuting last sender prunes empty account map.
    store.getState().toggleSenderMuted("acct-1", "@alice:example.org");
    expect(store.getState().isSenderMuted("acct-1", "@alice:example.org")).toBe(false);
    expect(store.getState().mutedSendersByAccount["acct-1"]).toEqual({
      "@bob:example.org": true,
    });

    store.getState().setSenderMuted("acct-1", "@bob:example.org", false);
    expect(store.getState().mutedSendersByAccount["acct-1"]).toBeUndefined();
    expect(store.getState().mutedSendersByAccount["acct-2"]).toEqual({
      "@carol:example.org": true,
    });

    store.getState().clearAccount("acct-2");
    expect(store.getState().mutedSendersByAccount).toEqual({});
  });

  it("persists preferences and normalizes rehydrated state", () => {
    const storage = createMemoryStorage();
    storage.setItem(
      "soundboard-audio-preferences",
      JSON.stringify({
        state: {
          masterVolume: 250,
          isMuted: true,
          mutedSendersByAccount: {
            "acct-1": {
              "@alice:example.org": true,
              "@invalid:example.org": false,
            },
            "acct-empty": {},
          },
        },
        version: 1,
      }),
    );

    const store = createSoundboardAudioPreferenceStore(storage);
    expect(store.getState().masterVolume).toBe(100);
    expect(store.getState().isMuted).toBe(true);
    expect(store.getState().mutedSendersByAccount).toEqual({
      "acct-1": { "@alice:example.org": true },
    });
  });

  it("drops forbidden prototype-pollution keys during rehydration and updates", () => {
    const storage = createMemoryStorage();
    storage.setItem(
      "soundboard-audio-preferences",
      JSON.stringify({
        state: {
          masterVolume: 75,
          isMuted: false,
          mutedSendersByAccount: JSON.parse(
            '{"__proto__":{"@evil:example.org":true},"constructor":{"@evil:example.org":true},"prototype":{"@evil:example.org":true},"acct-1":{"__proto__":true,"constructor":true,"prototype":true,"@alice:example.org":true}}',
          ),
        },
        version: 1,
      }),
    );

    const store = createSoundboardAudioPreferenceStore(storage);
    expect(Object.keys(store.getState().mutedSendersByAccount)).toEqual(["acct-1"]);
    expect(Object.keys(store.getState().mutedSendersByAccount["acct-1"] ?? {})).toEqual([
      "@alice:example.org",
    ]);
    expect(Object.prototype.hasOwnProperty.call(store.getState().mutedSendersByAccount, "constructor")).toBe(false);
    expect(({} as Record<string, unknown>)["@evil:example.org"]).toBeUndefined();

    store.getState().setSenderMuted("__proto__", "@alice:example.org", true);
    store.getState().setSenderMuted("acct-1", "constructor", true);
    store.getState().setSenderMuted("acct-1", "prototype", true);
    expect(Object.keys(store.getState().mutedSendersByAccount)).toEqual(["acct-1"]);
    expect(Object.keys(store.getState().mutedSendersByAccount["acct-1"] ?? {})).toEqual([
      "@alice:example.org",
    ]);
  });

  it("defaults legacyCompatFallbackEnabled to false, persists updates, and migrates v1 state cleanly", () => {
    const storage = createMemoryStorage();
    const store = createSoundboardAudioPreferenceStore(storage);
    expect(store.getState().legacyCompatFallbackEnabled).toBe(false);

    store.getState().setLegacyCompatFallbackEnabled(true);
    expect(store.getState().legacyCompatFallbackEnabled).toBe(true);

    // Rehydrating from persisted storage restores the opt-in setting.
    const rehydrated = createSoundboardAudioPreferenceStore(storage);
    expect(rehydrated.getState().legacyCompatFallbackEnabled).toBe(true);

    // Migrating legacy v1 payload without legacyCompatFallbackEnabled defaults cleanly to false.
    const legacyStorage = createMemoryStorage();
    legacyStorage.setItem(
      "soundboard-audio-preferences",
      JSON.stringify({
        state: {
          masterVolume: 80,
          isMuted: false,
          mutedSendersByAccount: {},
        },
        version: 1,
      }),
    );
    const migrated = createSoundboardAudioPreferenceStore(legacyStorage);
    expect(migrated.getState().masterVolume).toBe(80);
    expect(migrated.getState().legacyCompatFallbackEnabled).toBe(false);
  });
});
