// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoipScreenAudioCandidate } from "@/core/types";
import { NativeScreenShareAudioSection } from "./native-screen-share-audio-section";
import type { ScreenShareDialogController } from "./screen-share-dialog-state";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? _key,
  }),
}));

function makeCandidate(
  overrides: Partial<VoipScreenAudioCandidate> & Pick<VoipScreenAudioCandidate, "id" | "kind" | "label">,
): VoipScreenAudioCandidate {
  return {
    available: true,
    detail: null,
    suggested: false,
    suggestion_reason: null,
    unavailable_reason: null,
    ...overrides,
  };
}

interface MockControllerState {
  nativeAudioCandidates: VoipScreenAudioCandidate[];
  nativeAudioSourceId: string;
  isLoadingNativeAudio: boolean;
  hasLoadedNativeAudio: boolean;
  nativeAudioError: string | null;
  isStarting: boolean;
}

describe("NativeScreenShareAudioSection", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  function createHarness(initial: Partial<MockControllerState> = {}) {
    let state: MockControllerState = {
      nativeAudioCandidates: [],
      nativeAudioSourceId: "",
      isLoadingNativeAudio: false,
      hasLoadedNativeAudio: true,
      nativeAudioError: null,
      isStarting: false,
      ...initial,
    };

    const loadNativeAudioCandidates = vi.fn(async () => undefined);
    const setNativeAudioSourceId = vi.fn((nextId: string) => {
      state = { ...state, nativeAudioSourceId: nextId };
      renderCurrent();
    });

    function buildController(): ScreenShareDialogController {
      return {
        nativeAudioCandidates: state.nativeAudioCandidates,
        nativeAudioSourceId: state.nativeAudioSourceId,
        setNativeAudioSourceId,
        isLoadingNativeAudio: state.isLoadingNativeAudio,
        hasLoadedNativeAudio: state.hasLoadedNativeAudio,
        nativeAudioError: state.nativeAudioError,
        isStarting: state.isStarting,
        loadNativeAudioCandidates,
      } as unknown as ScreenShareDialogController;
    }

    function renderCurrent() {
      root.render(<NativeScreenShareAudioSection controller={buildController()} />);
    }

    async function render(patch?: Partial<MockControllerState>) {
      if (patch) {
        state = { ...state, ...patch };
      }
      await act(async () => {
        renderCurrent();
      });
    }

    return {
      render,
      getState: () => state,
      setNativeAudioSourceId,
      loadNativeAudioCandidates,
    };
  }

  it("renders a loading skeleton beside a disabled mute button during initial discovery, then fades into the Audio Dock", async () => {
    const harness = createHarness({
      isLoadingNativeAudio: true,
      hasLoadedNativeAudio: false,
      nativeAudioCandidates: [],
      nativeAudioSourceId: "",
    });
    await harness.render();

    const skeleton = container.querySelector('[data-slot="native-audio-loading-skeleton"]');
    const muteBtn = container.querySelector<HTMLButtonElement>('[data-slot="native-audio-mute-btn"]');
    const refreshBtn = container.querySelector<HTMLButtonElement>('[data-slot="native-audio-refresh-btn"]');
    expect(skeleton).not.toBeNull();
    expect(container.querySelector('[data-slot="native-audio-combobox"]')).toBeNull();
    expect(muteBtn?.disabled).toBe(true);
    expect(refreshBtn?.disabled).toBe(true);
    expect(refreshBtn?.querySelector("svg")?.getAttribute("class")).toContain("animate-spin");
    expect(container.querySelector('[data-slot="native-audio-empty"]')).toBeNull();

    await harness.render({
      isLoadingNativeAudio: false,
      hasLoadedNativeAudio: true,
      nativeAudioCandidates: [
        makeCandidate({
          id: "app-ff-1",
          kind: "application",
          label: "Firefox",
          detail: "YouTube — Mozilla Firefox",
          suggested: true,
        }),
      ],
      nativeAudioSourceId: "app-ff-1",
    });

    expect(container.querySelector('[data-slot="native-audio-loading-skeleton"]')).toBeNull();
    const trigger = container.querySelector<HTMLButtonElement>('[data-slot="native-audio-combobox"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.className).toContain("animate-in");
    expect(trigger?.className).toContain("fade-in-0");
    expect(trigger?.className).toContain("motion-reduce:animate-none");
    expect(container.querySelector('[data-slot="native-audio-trigger-label"]')?.textContent).toBe("Firefox");
    expect(container.querySelector('[data-slot="native-audio-suggested-badge"]')?.textContent).toBe("Suggested");
    expect(muteBtn?.disabled).toBe(false);
    expect(muteBtn?.getAttribute("aria-pressed")).toBe("true");
  });

  it("supports 1-click mute/unmute toggle with mute memory across rotated UUID refreshes and smart fallbacks", async () => {
    const harness = createHarness({
      hasLoadedNativeAudio: true,
      nativeAudioCandidates: [
        makeCandidate({ id: "sys-1", kind: "system_output", label: "System audio", detail: "Excludes Tungstn" }),
        makeCandidate({ id: "app-ff-1", kind: "application", label: "Firefox", suggested: true }),
        makeCandidate({ id: "app-sp-1", kind: "application", label: "Spotify" }),
      ],
      nativeAudioSourceId: "app-sp-1",
    });
    await harness.render();

    const muteBtn = () => container.querySelector<HTMLButtonElement>('[data-slot="native-audio-mute-btn"]')!;
    expect(muteBtn().getAttribute("aria-pressed")).toBe("true");
    expect(muteBtn().querySelector("svg")?.getAttribute("class")).toContain("text-primary");

    // 1. Click mute -> switches to Video only and remembers Spotify.
    await act(async () => {
      muteBtn().click();
    });
    expect(harness.getState().nativeAudioSourceId).toBe("");
    expect(muteBtn().getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector('[data-slot="native-audio-trigger-label"]')?.textContent).toBe("Video only");

    // 2. Refresh rotates opaque UUIDs in Electron main while muted.
    await harness.render({
      nativeAudioCandidates: [
        makeCandidate({ id: "sys-2", kind: "system_output", label: "System audio", detail: "Excludes Tungstn" }),
        makeCandidate({ id: "app-ff-2", kind: "application", label: "Firefox", suggested: true }),
        makeCandidate({ id: "app-sp-2", kind: "application", label: "Spotify" }),
      ],
    });

    // Click unmute -> matches remembered (kind, label) = Spotify -> restores app-sp-2!
    await act(async () => {
      muteBtn().click();
    });
    expect(harness.getState().nativeAudioSourceId).toBe("app-sp-2");
    expect(container.querySelector('[data-slot="native-audio-trigger-label"]')?.textContent).toBe("Spotify");

    // 3. Mute again, then Spotify closes -> unmute falls back to suggested candidate (Firefox).
    await act(async () => {
      muteBtn().click();
    });
    await harness.render({
      nativeAudioCandidates: [
        makeCandidate({ id: "sys-3", kind: "system_output", label: "System audio" }),
        makeCandidate({ id: "app-ff-3", kind: "application", label: "Firefox", suggested: true }),
      ],
    });
    await act(async () => {
      muteBtn().click();
    });
    expect(harness.getState().nativeAudioSourceId).toBe("app-ff-3");

    // 4. Mute again, Firefox closes and no remaining candidate is suggested -> falls back to first available candidate.
    await act(async () => {
      muteBtn().click();
    });
    await harness.render({
      nativeAudioCandidates: [
        makeCandidate({ id: "sys-4", kind: "system_output", label: "System audio" }),
        makeCandidate({ id: "app-vlc-4", kind: "application", label: "VLC" }),
      ],
    });
    await act(async () => {
      muteBtn().click();
    });
    expect(harness.getState().nativeAudioSourceId).toBe("sys-4");

    // 5. Keyboard shortcut M toggles mute/unmute when menu is closed, matching the (M) tooltip.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "m", bubbles: true }));
    });
    expect(harness.getState().nativeAudioSourceId).toBe("");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "M", bubbles: true }));
    });
    expect(harness.getState().nativeAudioSourceId).toBe("sys-4");
  });

  it("renders a portaled grouped popover with detail sublines, Suggested badge, background refresh on open, and keyboard navigation", async () => {
    const harness = createHarness({
      hasLoadedNativeAudio: true,
      nativeAudioCandidates: [
        makeCandidate({
          id: "sys-1",
          kind: "system_output",
          label: "System audio (excluding Tungstn)",
          detail: "Excludes Tungstn call audio and notifications.",
        }),
        makeCandidate({
          id: "app-ff-1",
          kind: "application",
          label: "Firefox",
          detail: "YouTube — Playing audio",
          suggested: true,
        }),
        makeCandidate({
          id: "app-sp-1",
          kind: "application",
          label: "Spotify",
          detail: "Playing audio",
        }),
      ],
      nativeAudioSourceId: "app-ff-1",
    });
    await harness.render();

    const trigger = container.querySelector<HTMLButtonElement>('[data-slot="native-audio-combobox"]')!;
    await act(async () => {
      trigger.click();
    });

    // Opening dropdown triggers quiet background refresh without disabling controls or closing menu.
    expect(harness.loadNativeAudioCandidates).toHaveBeenCalledExactlyOnceWith(undefined, true);
    expect(trigger.disabled).toBe(false);

    // Popover content is portaled outside container into document.body so dialog overflow never clips it.
    const listbox = document.querySelector<HTMLDivElement>('[data-slot="native-audio-listbox"]');
    expect(listbox).not.toBeNull();
    expect(container.contains(listbox)).toBe(false);
    expect(document.activeElement).toBe(listbox);

    const appsHeader = document.querySelector('[data-slot="native-audio-apps-header"]');
    expect(appsHeader?.textContent).toBe("Applications");

    const options = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-slot="native-audio-option"]'));
    expect(options.map((node) => node.getAttribute("data-audio-id"))).toEqual([
      "",
      "sys-1",
      "app-ff-1",
      "app-sp-1",
    ]);
    expect(options[0]?.textContent).toContain("Video only");
    expect(options[1]?.textContent).toContain("System audio (excluding Tungstn)");
    expect(options[1]?.textContent).toContain("Excludes Tungstn call audio and notifications.");
    expect(options[2]?.textContent).toContain("Firefox");
    expect(options[2]?.textContent).toContain("YouTube — Playing audio");
    expect(options[2]?.querySelector('[data-slot="native-audio-option-suggested"]')?.textContent).toBe("Suggested");
    expect(options[2]?.getAttribute("aria-selected")).toBe("true");

    // Keyboard navigation: End -> Home -> ArrowDown -> Enter selects System audio and returns focus to trigger.
    await act(async () => {
      listbox!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(listbox?.getAttribute("aria-activedescendant")).toBe(options[3]?.id);

    await act(async () => {
      listbox!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(listbox?.getAttribute("aria-activedescendant")).toBe(options[0]?.id);

    await act(async () => {
      listbox!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(listbox?.getAttribute("aria-activedescendant")).toBe(options[1]?.id);

    await act(async () => {
      listbox!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(harness.getState().nativeAudioSourceId).toBe("sys-1");
    expect(document.querySelector('[data-slot="native-audio-listbox"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Re-open with ArrowDown on trigger and dismiss with Escape returning focus cleanly.
    await act(async () => {
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const reopenedListbox = document.querySelector<HTMLDivElement>('[data-slot="native-audio-listbox"]');
    expect(reopenedListbox).not.toBeNull();
    expect(harness.loadNativeAudioCandidates).toHaveBeenCalledTimes(2);

    await act(async () => {
      reopenedListbox!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    await act(async () => {
      reopenedListbox!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[data-slot="native-audio-listbox"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    // Selection unchanged on Escape.
    expect(harness.getState().nativeAudioSourceId).toBe("sys-1");
  });

  it("deduplicates repeated Linux PipeWire unavailable Audio/Sink reasons into a single calm muted note", async () => {
    const sharedReason = "System output capture is not supported yet on Linux; choose an application stream instead.";
    const harness = createHarness({
      hasLoadedNativeAudio: true,
      nativeAudioCandidates: [
        makeCandidate({
          id: "sink-hdmi",
          kind: "system_output",
          label: "HDMI / DisplayPort",
          available: false,
          unavailable_reason: sharedReason,
        }),
        makeCandidate({
          id: "sink-usb",
          kind: "system_output",
          label: "USB Audio Headset",
          available: false,
          unavailable_reason: sharedReason,
        }),
        makeCandidate({
          id: "sink-analog",
          kind: "system_output",
          label: "Built-in Audio Analog Stereo",
          available: false,
          unavailable_reason: sharedReason,
        }),
        makeCandidate({
          id: "app-ff-1",
          kind: "application",
          label: "Firefox",
          detail: "Music tab",
          available: true,
          suggested: true,
        }),
      ],
      nativeAudioSourceId: "app-ff-1",
    });
    await harness.render();

    const notes = Array.from(container.querySelectorAll('[data-slot="native-audio-unavailable-note"]'));
    expect(notes).toHaveLength(1);
    expect(notes[0]?.textContent).toBe(sharedReason);
    expect(notes[0]?.className).toContain("text-xs");
    expect(notes[0]?.className).toContain("text-muted-foreground");
    // No warning StatusPanel spam cards!
    expect(container.querySelectorAll('[role="status"]')).toHaveLength(0);
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });

  it("renders an available Linux system_output candidate in the base group above Applications, allows selecting it, and renders restricted sandbox reasons calmly when unavailable", async () => {
    const harness = createHarness({
      hasLoadedNativeAudio: true,
      nativeAudioCandidates: [
        makeCandidate({
          id: "linux-sys-out",
          kind: "system_output",
          label: "System audio (excluding Tungstn)",
          detail: "Captures desktop audio without Tungstn call audio or notifications.",
          available: true,
        }),
        makeCandidate({
          id: "app-ff-1",
          kind: "application",
          label: "Firefox",
          detail: "YouTube — Playing audio",
          available: true,
          suggested: true,
        }),
      ],
      nativeAudioSourceId: "app-ff-1",
    });
    await harness.render();

    const trigger = container.querySelector<HTMLButtonElement>('[data-slot="native-audio-combobox"]')!;
    await act(async () => {
      trigger.click();
    });

    const listbox = document.querySelector<HTMLDivElement>('[data-slot="native-audio-listbox"]')!;
    const appsHeader = listbox.querySelector('[data-slot="native-audio-apps-header"]')!;
    const options = Array.from(listbox.querySelectorAll<HTMLButtonElement>('[data-slot="native-audio-option"]'));
    expect(options.map((node) => node.getAttribute("data-audio-id"))).toEqual([
      "",
      "linux-sys-out",
      "app-ff-1",
    ]);

    // System audio (excluding Tungstn) appears in the base group above the Applications header.
    const systemOption = options[1]!;
    expect(systemOption.textContent).toContain("System audio (excluding Tungstn)");
    expect(
      systemOption.compareDocumentPosition(appsHeader) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    expect(
      appsHeader.compareDocumentPosition(options[2]!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);

    // Selecting it updates the selected source cleanly and closes the menu.
    await act(async () => {
      systemOption.click();
    });
    expect(harness.getState().nativeAudioSourceId).toBe("linux-sys-out");
    expect(document.querySelector('[data-slot="native-audio-listbox"]')).toBeNull();
    expect(container.querySelector('[data-slot="native-audio-trigger-label"]')?.textContent).toBe(
      "System audio (excluding Tungstn)",
    );
    expect(
      container.querySelector<HTMLButtonElement>('[data-slot="native-audio-mute-btn"]')?.getAttribute("aria-pressed"),
    ).toBe("true");

    // When a restricted sandbox marks system_output unavailable, its reason still renders calmly.
    const sandboxReason = "System audio capture requires PipeWire access to playback streams outside this sandbox.";
    await harness.render({
      nativeAudioCandidates: [
        makeCandidate({
          id: "linux-sys-out",
          kind: "system_output",
          label: "System audio (excluding Tungstn)",
          available: false,
          unavailable_reason: sandboxReason,
        }),
        makeCandidate({
          id: "app-ff-1",
          kind: "application",
          label: "Firefox",
          available: true,
        }),
      ],
      nativeAudioSourceId: "app-ff-1",
    });

    const notes = Array.from(container.querySelectorAll('[data-slot="native-audio-unavailable-note"]'));
    expect(notes).toHaveLength(1);
    expect(notes[0]?.textContent).toBe(sandboxReason);
    expect(container.querySelectorAll('[role="status"]')).toHaveLength(0);
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });

  it("preserves calm empty-streams and error-state fallbacks while keeping video-only sharing available", async () => {
    // 1. Empty available candidates after load.
    const harness = createHarness({
      hasLoadedNativeAudio: true,
      isLoadingNativeAudio: false,
      nativeAudioCandidates: [],
      nativeAudioSourceId: "",
      nativeAudioError: null,
    });
    await harness.render();

    const emptyPanel = container.querySelector('[data-slot="native-audio-empty"]');
    expect(emptyPanel).not.toBeNull();
    expect(emptyPanel?.textContent).toContain("No application audio streams found.");
    expect(container.querySelector('[data-slot="native-audio-trigger-label"]')?.textContent).toBe("Video only");
    expect(container.querySelector<HTMLButtonElement>('[data-slot="native-audio-mute-btn"]')?.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('[data-slot="native-audio-combobox"]')?.disabled).toBe(false);

    // Clicking manual refresh calls loadNativeAudioCandidates().
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-slot="native-audio-refresh-btn"]')?.click();
    });
    expect(harness.loadNativeAudioCandidates).toHaveBeenCalledOnce();

    // 2. Discovery error keeps video-only available and displays warning StatusPanel.
    await harness.render({
      hasLoadedNativeAudio: false,
      isLoadingNativeAudio: false,
      nativeAudioCandidates: [],
      nativeAudioSourceId: "",
      nativeAudioError: "Unable to list audio sources for screen sharing",
    });
    const errorPanel = container.querySelector('[data-slot="native-audio-error"]');
    expect(errorPanel).not.toBeNull();
    expect(errorPanel?.textContent).toContain("Unable to list audio sources for screen sharing");
    expect(errorPanel?.textContent).toContain("Video-only sharing remains available.");
    expect(container.querySelector('[data-slot="native-audio-empty"]')).toBeNull();
    expect(container.querySelector('[data-slot="native-audio-loading-skeleton"]')).toBeNull();
    expect(container.querySelector('[data-slot="native-audio-trigger-label"]')?.textContent).toBe("Video only");
  });
});
