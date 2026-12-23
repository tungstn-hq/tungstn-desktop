// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { preferenceKeys } from "@/core/preferences/preference-keys";
import { useClientStore } from "@/stores/client-store";

const prefStore = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
}));

const notificationAudioMocks = vi.hoisted(() => ({
  activeValue: null as string | null,
  previewNotificationSound: vi.fn(),
  stopNotificationSoundPreview: vi.fn(),
  isNotificationSoundPreviewActive: vi.fn(),
}));

vi.mock("@/core/bridge/preferences", () => ({
  getPreference: vi.fn((key: string) => {
    if (prefStore.values.has(key)) return Promise.resolve(prefStore.values.get(key));
    const bare = key.replace(/^accounts\.[^.]+\./, "");
    if (prefStore.values.has(bare)) return Promise.resolve(prefStore.values.get(bare));
    return Promise.resolve(null);
  }),
  setPreference: vi.fn(async (key: string, value: unknown) => {
    prefStore.values.set(key, value);
  }),
}));

vi.mock("@/features/notifications", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/notifications")>();
  return {
    ...actual,
    previewNotificationSound: notificationAudioMocks.previewNotificationSound,
    stopNotificationSoundPreview: notificationAudioMocks.stopNotificationSoundPreview,
    isNotificationSoundPreviewActive: notificationAudioMocks.isNotificationSoundPreviewActive,
  };
});

import { NotificationsSettingsSection } from "./notifications-settings";

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe("NotificationsSettingsSection call sound selectors", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    prefStore.values.clear();
    prefStore.values.set(preferenceKeys.notificationSoundIncomingCall, "ring:A");
    prefStore.values.set(preferenceKeys.notificationSoundOutgoingCall, "ring:C");
    notificationAudioMocks.activeValue = null;
    notificationAudioMocks.previewNotificationSound.mockReset().mockImplementation(async (value: string) => {
      notificationAudioMocks.activeValue = value;
    });
    notificationAudioMocks.stopNotificationSoundPreview.mockReset().mockImplementation(() => {
      notificationAudioMocks.activeValue = null;
    });
    notificationAudioMocks.isNotificationSoundPreviewActive.mockReset().mockImplementation(
      (value?: string) =>
        notificationAudioMocks.activeValue !== null
        && (value === undefined || notificationAudioMocks.activeValue === value),
    );

    useClientStore.setState({ activeClientId: "client-1" });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders separate incoming and outgoing call sound rows, previews each in a loop, and stops previous preview on switch", async () => {
    await act(async () => {
      root.render(createElement(NotificationsSettingsSection));
      await flush();
    });

    expect(container.textContent).toContain("Incoming call sound");
    expect(container.textContent).toContain("Outgoing call sound");

    const previewButtons = [...container.querySelectorAll("button")].filter(
      (button) => button.textContent?.includes("Preview") || button.textContent?.includes("Stop"),
    );
    // Order: message, mention, incoming call, outgoing call
    expect(previewButtons.length).toBe(4);
    const incomingPreviewBtn = previewButtons[2]!;
    const outgoingPreviewBtn = previewButtons[3]!;

    // Start incoming call looping preview.
    await act(async () => {
      incomingPreviewBtn.click();
      await flush();
    });
    expect(notificationAudioMocks.previewNotificationSound).toHaveBeenLastCalledWith(
      "ring:A",
      0.7,
      expect.objectContaining({ loop: true }),
    );
    expect(incomingPreviewBtn.textContent).toContain("Stop");

    // Switch to outgoing call looping preview -> plays ring:C with loop: true and stops incoming button state.
    await act(async () => {
      outgoingPreviewBtn.click();
      await flush();
    });
    expect(notificationAudioMocks.previewNotificationSound).toHaveBeenLastCalledWith(
      "ring:C",
      0.7,
      expect.objectContaining({ loop: true }),
    );
    expect(incomingPreviewBtn.textContent).toContain("Preview");
    expect(outgoingPreviewBtn.textContent).toContain("Stop");

    // Toggle outgoing preview off.
    await act(async () => {
      outgoingPreviewBtn.click();
      await flush();
    });
    expect(notificationAudioMocks.stopNotificationSoundPreview).toHaveBeenCalled();
    expect(outgoingPreviewBtn.textContent).toContain("Preview");
  });
});
