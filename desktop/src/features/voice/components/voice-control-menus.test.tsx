// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActiveStreamControlMenu, VoiceAudioDeviceMenu } from "./voice-control-menus";
import { useVoiceStore } from "../state/voice-store";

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

describe("ActiveStreamControlMenu", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useVoiceStore.setState({ isLocalPreviewPaused: false });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    useVoiceStore.setState({ isLocalPreviewPaused: false });
  });

  it("toggles Pause local preview and Show local preview in voice store", async () => {
    await act(async () => {
      root.render(
        <ActiveStreamControlMenu
          changeSettingsLabel="Change stream settings"
          stopLabel="Stop screen share"
          onChangeSettings={vi.fn()}
          onStop={vi.fn()}
          trigger={<button type="button" aria-label="Screen share options">Share</button>}
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Screen share options"]',
    )!;
    await act(async () => pointerDown(trigger));
    const pauseItem = menuItem("Pause local preview");
    expect(pauseItem).toBeDefined();

    await act(async () => {
      pauseItem?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(useVoiceStore.getState().isLocalPreviewPaused).toBe(true);
    expect(menuItem("Pause local preview")).toBeUndefined();
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));

    await act(async () => pointerDown(trigger));
    const showItem = menuItem("Show local preview");
    expect(showItem).toBeDefined();

    await act(async () => {
      showItem?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(useVoiceStore.getState().isLocalPreviewPaused).toBe(false);
    expect(menuItem("Show local preview")).toBeUndefined();
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("stays open when reopened immediately before deferred close focus runs", async () => {
    await act(async () => {
      root.render(
        <ActiveStreamControlMenu
          changeSettingsLabel="Change stream settings"
          stopLabel="Stop screen share"
          onChangeSettings={vi.fn()}
          onStop={vi.fn()}
          trigger={<button type="button" aria-label="Screen share options">Share</button>}
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Screen share options"]',
    )!;
    await act(async () => pointerDown(trigger));
    const pauseItem = menuItem("Pause local preview");
    expect(pauseItem).toBeDefined();

    await act(async () => {
      pauseItem?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(useVoiceStore.getState().isLocalPreviewPaused).toBe(true);
    expect(menuItem("Pause local preview")).toBeUndefined();

    // Reopen in the same turn without waiting for Radix's deferred FocusScope setTimeout(0).
    await act(async () => pointerDown(trigger));
    expect(menuItem("Show local preview")).toBeDefined();

    // Allow the stale close's setTimeout(0) focus restoration timer to fire.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const showItem = menuItem("Show local preview");
    expect(showItem).toBeDefined();

    await act(async () => {
      showItem?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(useVoiceStore.getState().isLocalPreviewPaused).toBe(false);
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("does not suppress onCloseAutoFocus when a controlled parent vetoes reopening", async () => {
    const onCloseAutoFocus = vi.fn();
    const onOpenChange = vi.fn();
    const renderMenu = (open: boolean) => (
      <ActiveStreamControlMenu
        open={open}
        onOpenChange={onOpenChange}
        onCloseAutoFocus={onCloseAutoFocus}
        changeSettingsLabel="Change stream settings"
        stopLabel="Stop screen share"
        onChangeSettings={vi.fn()}
        onStop={vi.fn()}
        trigger={<button type="button" aria-label="Screen share options">Share</button>}
      />
    );

    await act(async () => {
      root.render(renderMenu(true));
    });
    expect(menuItem("Pause local preview")).toBeDefined();

    // Parent closes the controlled menu, scheduling FocusScope's deferred setTimeout(0).
    await act(async () => {
      root.render(renderMenu(false));
    });
    expect(menuItem("Pause local preview")).toBeUndefined();

    // Trigger requests reopen, but the controlled parent ignores/vetoes it (stays open={false}).
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Screen share options"]',
    )!;
    await act(async () => pointerDown(trigger));
    expect(onOpenChange).toHaveBeenCalledWith(true);

    // Deferred close focus handler must still run because the menu never committed open={true}.
    await vi.waitFor(() => expect(onCloseAutoFocus).toHaveBeenCalledTimes(1));
  });
});
