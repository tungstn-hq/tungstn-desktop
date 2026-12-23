// @vitest-environment happy-dom

import { describe, expect, it } from "vitest";
import type { StateStorage } from "zustand/middleware";
import {
  createTrustedVoiceFocusStore,
  normalizeTrustedFocusOrigin,
} from "./trusted-voice-focus-store";

function memoryStorage(): StateStorage {
  const data = new Map<string, string>();
  return {
    getItem: (name) => data.get(name) ?? null,
    setItem: (name, value) => {
      data.set(name, value);
    },
    removeItem: (name) => {
      data.delete(name);
    },
  };
}

describe("trusted-voice-focus-store", () => {
  it("accepts only canonical HTTPS origins without paths, queries, fragments, or credentials", () => {
    expect(normalizeTrustedFocusOrigin("https://livekit-jwt.call.matrix.org")).toBe(
      "https://livekit-jwt.call.matrix.org",
    );
    expect(normalizeTrustedFocusOrigin("https://livekit.example.org:8443")).toBe(
      "https://livekit.example.org:8443",
    );

    for (const invalid of [
      "",
      "http://livekit.example.org",
      "https://livekit.example.org/",
      "https://livekit.example.org/jwt",
      "https://livekit.example.org?foo=bar",
      "https://livekit.example.org#frag",
      "https://user@livekit.example.org",
      "not-a-url",
      null,
      42,
    ]) {
      expect(normalizeTrustedFocusOrigin(invalid)).toBeNull();
    }
  });

  it("scopes trusted origins per account and persists across rehydration", () => {
    const storage = memoryStorage();
    const store = createTrustedVoiceFocusStore(storage);

    store.getState().trustOrigin("alice@example.org", "https://livekit-jwt.call.matrix.org");
    store.getState().trustOrigin("alice@example.org", "https://livekit-jwt.call.matrix.org");
    store.getState().trustOrigin("alice@example.org", "http://insecure.example.org");

    expect(store.getState().isOriginTrusted("alice@example.org", "https://livekit-jwt.call.matrix.org")).toBe(true);
    expect(store.getState().isOriginTrusted("bob@example.org", "https://livekit-jwt.call.matrix.org")).toBe(false);
    expect(store.getState().originsByAccount["alice@example.org"]).toEqual([
      "https://livekit-jwt.call.matrix.org",
    ]);

    const rehydrated = createTrustedVoiceFocusStore(storage);
    expect(rehydrated.getState().isOriginTrusted("alice@example.org", "https://livekit-jwt.call.matrix.org")).toBe(true);

    rehydrated.getState().revokeOrigin("alice@example.org", "https://livekit-jwt.call.matrix.org");
    expect(rehydrated.getState().isOriginTrusted("alice@example.org", "https://livekit-jwt.call.matrix.org")).toBe(false);
    expect(rehydrated.getState().originsByAccount["alice@example.org"]).toBeUndefined();
  });
});
