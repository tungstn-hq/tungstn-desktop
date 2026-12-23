// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceAudioDeviceMenu } from "./voice-control-menus";

const mocks = vi.hoisted(() => ({
  inputSetValue: vi.fn(async () => undefined),
  outputSetValue: vi.fn(async () => undefined),
  refresh: vi.fn(async () => undefined),
  requestPermission: vi.fn(async () => undefined),
}));

vi.mock("@/hooks/use-preference", async () => {
  const actual = await vi.importActual<typeof import("@/hooks/use-preference")>(
    "@/hooks/use-preference",
  );
  return {
    ...actual,
    usePreference: (key: string) => key === actual.preferenceKeys.audioInputDeviceId
      ? {
        value: "mic-default",
        setValue: mocks.inputSetValue,
      }
      : {
        value: "output-default",
        setValue: mocks.outputSetValue,
      },
  };
});

vi.mock("@/hooks/use-audio-devices", () => ({
  useAudioDeviceInventory: () => ({
    inputs: [
      {
        deviceId: "mic-default",
        kind: "audioinput",
        isSystemDefault: true,
        label: "System microphone",
      },
      {
        deviceId: "studio-mic",
        kind: "audioinput",
        isSystemDefault: false,
        label: "Studio microphone",
      },
    ],
    outputs: [
      {
        deviceId: "output-default",
        kind: "audiooutput",
        isSystemDefault: true,
        label: "System output",
      },
      {
        deviceId: "headphones",
        kind: "audiooutput",
        isSystemDefault: false,
        label: "Headphones",
      },
    ],
    hasDeviceLabels: true,
    isLoading: false,
    isRequestingPermission: false,
    error: null,
    refresh: mocks.refresh,
    requestPermission: mocks.requestPermission,
  }),
}));

function pointerDown(element: Element) {
  element.dispatchEvent(new MouseEvent("pointerdown", {
    bubbles: true,
    button: 0,
  }));
}

function menuItem(label: string): HTMLElement | undefined {
  return Array.from(
    document.body.querySelectorAll<HTMLElement>(
      '[role="menuitem"], [role="menuitemradio"]',
    ),
  ).find((item) => item.textContent?.includes(label));
}

describe("VoiceAudioDeviceMenu", () => {
  let container: HTMLDivElement;
  let root: Root;
  const onOpenSettings = vi.fn();

  beforeEach(async () => {
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root.render(
        <>
          <VoiceAudioDeviceMenu
            deviceType="input"
            onOpenSettings={onOpenSettings}
          />
          <VoiceAudioDeviceMenu
            deviceType="output"
            onOpenSettings={onOpenSettings}
          />
        </>,
      );
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("keeps input and output selection in separate device submenus", async () => {
    const inputTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Choose input device"]',
    );
    const outputTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Choose output device"]',
    );
    expect(inputTrigger).not.toBeNull();
    expect(outputTrigger).not.toBeNull();

    await act(async () => {
      if (inputTrigger) pointerDown(inputTrigger);
    });
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(menuItem("Input Device")).toBeDefined();
    expect(menuItem("Output Device")).toBeUndefined();

    await act(async () => {
      menuItem("Input Device")?.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true,
        key: "ArrowRight",
      }));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    await act(async () => {
      menuItem("Studio microphone")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    expect(mocks.inputSetValue).toHaveBeenCalledWith("studio-mic");
    expect(mocks.outputSetValue).not.toHaveBeenCalled();

    // The input menu returns focus on the next turn after selection.
    await vi.waitFor(() => expect(document.activeElement).toBe(inputTrigger));
    await act(async () => {
      if (outputTrigger) pointerDown(outputTrigger);
    });
    expect(menuItem("Output Device")).toBeDefined();
    expect(menuItem("Input Device")).toBeUndefined();

    await act(async () => {
      menuItem("Output Device")?.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true,
        key: "ArrowRight",
      }));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    await act(async () => {
      menuItem("Headphones")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    expect(mocks.outputSetValue).toHaveBeenCalledWith("headphones");
  });

  it("opens the full voice settings from the menu", async () => {
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Choose input device"]',
    );

    await act(async () => {
      if (trigger) pointerDown(trigger);
    });
    await act(async () => {
      menuItem("Voice & Video Settings")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });
});
