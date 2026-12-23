// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isVoiceFrameratePreference,
  type VoiceFrameratePreference,
} from "@/features/voice/media/video-framerate";

const bridgeMocks = vi.hoisted(() => ({
  account: "alice",
  getPreference: vi.fn(),
  setPreference: vi.fn(async () => undefined),
}));

vi.mock("@/core/bridge/preferences", () => ({
  getPreference: bridgeMocks.getPreference,
  setPreference: bridgeMocks.setPreference,
}));

vi.mock("@/stores/client-store", () => ({
  useClientStore: (selector: (state: { activeClientId: string }) => unknown) =>
    selector({ activeClientId: bridgeMocks.account }),
}));

import { usePreference } from "./use-preference";

describe("usePreference", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  it("keeps previews private during account changes and ignores a retired account's pending write", async () => {
    bridgeMocks.account = "alice";
    let loadBob!: (value: boolean) => void;
    let saveAlice!: () => void;
    bridgeMocks.getPreference.mockImplementation(async (key: string) =>
      key.startsWith("accounts.alice.") ? true : new Promise<boolean>((resolve) => { loadBob = resolve; }));
    bridgeMocks.setPreference.mockImplementationOnce(() => new Promise((resolve) => { saveAlice = () => resolve(undefined); }));
    let save!: () => Promise<void>;
    function Preview() {
      const pref = usePreference("notifications.show_message_preview", true);
      save = () => pref.setValue(true);
      return createElement("output", null, !pref.isLoading && !pref.loadFailed && pref.value ? "shown" : "hidden");
    }
    await act(async () => root.render(createElement(Preview)));
    expect(container.textContent).toBe("shown");
    const writing = save();
    bridgeMocks.account = "bob";
    await act(async () => root.render(createElement(Preview)));
    expect(container.textContent).toBe("hidden");
    await act(async () => { loadBob(false); saveAlice(); await writing; });
    expect(container.textContent).toBe("hidden");
    bridgeMocks.account = "alice";
  });

  it("restores a valid union member whose type differs from the fallback", async () => {
    bridgeMocks.getPreference.mockResolvedValue("source");

    function Harness() {
      const preference = usePreference<VoiceFrameratePreference>(
        "voip.framerate",
        30,
        isVoiceFrameratePreference,
      );
      return createElement(
        "output",
        null,
        preference.isLoading ? "loading" : preference.value,
      );
    }

    await act(async () => {
      root.render(createElement(Harness));
      await Promise.resolve();
    });
    expect(container.textContent).toBe("source");

    await act(async () => root.render(null));
    await act(async () => {
      root.render(createElement(Harness));
      await Promise.resolve();
    });
    expect(container.textContent).toBe("source");
  });
});
