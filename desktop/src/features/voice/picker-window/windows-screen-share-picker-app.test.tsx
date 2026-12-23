// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  PickerAPI,
  PickerAudioOption,
  PickerInitPayload,
  PickerStatePayload,
  PickerThemePayload,
  PickerVideoCard,
} from "./picker-api";
import { WindowsScreenSharePickerApp } from "./windows-screen-share-picker-app";

const DEFAULT_THEME: PickerThemePayload = {
  polarity: "dark",
  accentColor: "#5b7cfa",
  inForcedColorsMode: false,
  prefersReducedTransparency: false,
  useAcrylic: false,
  colorOverrides: {},
};

function makeCard(
  overrides: Partial<PickerVideoCard> & Pick<PickerVideoCard, "key" | "kind" | "title">,
): PickerVideoCard {
  return {
    subtitle: null,
    isPrimary: false,
    resolutionLabel: null,
    frequency: null,
    thumbnailDataUrl: null,
    appIconDataUrl: null,
    hasMatchedAudio: false,
    matchedAudioKey: null,
    hasMultipleMatchedAudio: false,
    isLive: false,
    ...overrides,
  };
}

function makeAudio(
  overrides: Partial<PickerAudioOption> & Pick<PickerAudioOption, "key" | "kind" | "label">,
): PickerAudioOption {
  return {
    detail: null,
    available: true,
    unavailableReason: null,
    appIconDataUrl: null,
    pid: null,
    matchedWindowKeys: [],
    ...overrides,
  };
}

function makeState(overrides: Partial<PickerStatePayload> = {}): PickerStatePayload {
  return {
    mode: "start",
    phase: "ready",
    qualitySummary: "1080p \u00B7 60 fps",
    activeSourceKey: null,
    videoCards: [
      makeCard({
        key: "display:1:10",
        kind: "screen",
        title: "Display 1",
        subtitle: "Dell U2723QE",
        isPrimary: true,
        resolutionLabel: "1440p",
        frequency: 165,
      }),
      makeCard({
        key: "display:2:20",
        kind: "screen",
        title: "Display 2",
        resolutionLabel: "1080p",
        frequency: 60,
      }),
      makeCard({
        key: "window:200:5000:11",
        kind: "window",
        title: "YouTube - Google Chrome",
        appIconDataUrl: "data:image/png;base64,iVBORw0KGgo=",
        hasMatchedAudio: true,
        matchedAudioKey: "pid:5002:chrome",
      }),
      makeCard({
        key: "window:300:6000:12",
        kind: "window",
        title: "Untitled - Notepad",
        hasMatchedAudio: false,
        matchedAudioKey: null,
      }),
    ],
    audioOptions: [
      makeAudio({
        key: "system",
        kind: "system",
        label: "System audio",
        detail: "Excludes call",
      }),
      makeAudio({
        key: "pid:5002:chrome",
        kind: "application",
        label: "Chrome",
        detail: "YouTube - Google Chrome",
        appIconDataUrl: "data:image/png;base64,iVBORw0KGgo=",
        pid: 5002,
        matchedWindowKeys: ["window:200:5000:11"],
      }),
      makeAudio({
        key: "pid:7000:spotify",
        kind: "application",
        label: "Spotify",
        pid: 7000,
      }),
    ],
    audioSupported: true,
    audioUnavailableReason: null,
    hasLoadedVideo: true,
    hasLoadedAudio: true,
    capabilitiesUnavailableReason: null,
    status: null,
    suggestedAudioKey: null,
    suggestedAudioNonce: 0,
    graceRemainingMs: 0,
    theme: DEFAULT_THEME,
    ...overrides,
  };
}

interface MountedPicker {
  container: HTMLDivElement;
  root: Root;
  api: PickerAPI & {
    ready: ReturnType<typeof vi.fn>;
    onState: ReturnType<typeof vi.fn>;
    refresh: ReturnType<typeof vi.fn>;
    refreshAudio: ReturnType<typeof vi.fn>;
    confirm: ReturnType<typeof vi.fn>;
    cancel: ReturnType<typeof vi.fn>;
    stopSharing: ReturnType<typeof vi.fn>;
  };
  pushState: (next: PickerStatePayload) => Promise<void>;
  slot: <T extends HTMLElement = HTMLElement>(name: string) => T | null;
  card: (key: string) => HTMLButtonElement;
  setSearch: (value: string) => Promise<void>;
  unmount: () => Promise<void>;
}

function setReactInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function mountPickerApp(
  initialState: PickerStatePayload = makeState(),
  customStrings: Record<string, string> = {},
): Promise<MountedPicker> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  let stateSubscriber: ((state: PickerStatePayload) => void) | null = null;
  const initPayload: PickerInitPayload = {
    state: initialState,
    strings: customStrings,
  };
  const api = {
    ready: vi.fn(async () => initPayload),
    onState: vi.fn((cb: (state: PickerStatePayload) => void) => {
      stateSubscriber = cb;
      return () => {
        if (stateSubscriber === cb) stateSubscriber = null;
      };
    }),
    refresh: vi.fn(async () => undefined),
    refreshAudio: vi.fn(async () => undefined),
    confirm: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    stopSharing: vi.fn(async () => undefined),
  };

  await act(async () => {
    root.render(<WindowsScreenSharePickerApp api={api} />);
  });

  const slot = <T extends HTMLElement = HTMLElement>(name: string) =>
    container.querySelector<T>(`[data-slot="${name}"]`);

  return {
    container,
    root,
    api,
    pushState: async (next: PickerStatePayload) => {
      await act(async () => {
        stateSubscriber?.(next);
      });
    },
    slot,
    card: (key: string) => container.querySelector<HTMLButtonElement>(`[data-card-key="${key}"]`)!,
    setSearch: async (value: string) => {
      const search = slot<HTMLInputElement>("search-input")!;
      await act(async () => {
        setReactInputValue(search, value);
      });
    },
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

describe("WindowsScreenSharePickerApp (React + Tailwind in-window modal)", () => {
  const mounted: MountedPicker[] = [];

  async function renderPicker(initialState?: PickerStatePayload): Promise<MountedPicker> {
    const instance = await mountPickerApp(initialState);
    mounted.push(instance);
    return instance;
  }

  afterEach(async () => {
    vi.useRealTimers();
    while (mounted.length > 0) {
      await mounted.pop()!.unmount();
    }
    document.documentElement.removeAttribute("style");
    document.documentElement.dataset.theme = "dark";
  });

  it("renders zero inline style attributes in the modal DOM and is immune to XSS and invalid theme tokens", async () => {
    const xssTitle = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>';
    const xssAudio = '<svg onload="window.__xss=3">Malicious Audio</svg>';
    const xssStatus = '<b>Injected</b><img src=x onerror="window.__xss=4">';
    const h = await renderPicker(
      makeState({
        videoCards: [
          makeCard({
            key: "window:1:10:1",
            kind: "window",
            title: xssTitle,
            hasMatchedAudio: true,
            matchedAudioKey: "pid:10:evil",
          }),
        ],
        audioOptions: [
          makeAudio({
            key: "pid:10:evil",
            kind: "application",
            label: xssAudio,
            detail: xssTitle,
            pid: 10,
          }),
        ],
        status: { variant: "error", message: xssStatus },
        theme: {
          ...DEFAULT_THEME,
          polarity: "light",
          colorOverrides: {
            "--app-color-primary": "#112233",
            "--app-color-background": "red; background:url(javascript:alert(1))",
            "--evil-token": "#ffffff",
          },
        },
      }),
    );

    // Strict CSP invariant: ZERO inline style attributes in rendered modal DOM!
    expect(h.container.querySelectorAll("[style]")).toHaveLength(0);
    expect((window as unknown as { __xss?: unknown }).__xss).toBeUndefined();
    expect(h.container.querySelectorAll("script")).toHaveLength(0);

    const card = h.card("window:1:10:1");
    expect(card.querySelector('[data-slot="card-title"]')?.textContent).toBe(xssTitle);
    expect(card.querySelectorAll('img[src="x"]')).toHaveLength(0);

    await act(async () => {
      card.click();
    });
    await act(async () => {
      h.slot<HTMLButtonElement>("audio-combobox")!.click();
    });
    expect(h.container.querySelectorAll("[style]")).toHaveLength(0);
    expect(h.slot("audio-trigger-label")?.textContent).toBe(xssAudio);
    expect(h.container.querySelectorAll("#picker-audio-listbox svg[onload]")).toHaveLength(0);
    expect(h.slot("status-slot")?.textContent).toContain(xssStatus);
    expect(h.slot("status-slot")?.querySelectorAll("b")).toHaveLength(0);

    // Theme polarity & allowlisted strict #rrggbb CSSOM custom properties.
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.style.getPropertyValue("--app-color-primary")).toBe("#112233");
    expect(document.documentElement.style.getPropertyValue("--app-color-background")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--evil-token")).toBe("");

    // Forced-colors mode clears custom --app-color-* overrides while preserving polarity.
    await h.pushState(
      makeState({
        theme: {
          ...DEFAULT_THEME,
          polarity: "light",
          inForcedColorsMode: true,
          colorOverrides: {
            "--app-color-primary": "#112233",
          },
        },
      }),
    );
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.style.getPropertyValue("--app-color-primary")).toBe("");
  });

  it("supports skeleton loading, segmented All/Screens/Windows tabs, live search, and Missing a window toggle", async () => {
    const h = await renderPicker(
      makeState({
        phase: "loading",
        hasLoadedVideo: false,
        videoCards: [],
      }),
    );
    expect(h.slot("skeleton-grid")).not.toBeNull();
    expect(h.slot("screens-section")).toBeNull();

    await h.pushState(makeState());
    expect(h.slot("skeleton-grid")).toBeNull();
    expect(h.slot("tab-screens")?.textContent).toBe("Screens (2)");
    expect(h.slot("tab-windows")?.textContent).toBe("Windows (2)");

    // Filter to Screens only.
    await act(async () => {
      h.slot<HTMLButtonElement>("tab-screens")!.click();
    });
    expect(h.slot("tab-screens")?.getAttribute("aria-selected")).toBe("true");
    expect(h.slot("screens-section")).not.toBeNull();
    expect(h.slot("windows-section")).toBeNull();

    // Filter to Windows only & toggle "Missing a window?" info StatusPanel.
    await act(async () => {
      h.slot<HTMLButtonElement>("tab-windows")!.click();
    });
    expect(h.slot("screens-section")).toBeNull();
    expect(h.slot("windows-section")).not.toBeNull();

    const missingBtn = h.slot<HTMLButtonElement>("missing-window-btn")!;
    expect(missingBtn.getAttribute("aria-expanded")).toBe("false");
    expect(h.slot("missing-window-panel")).toBeNull();
    await act(async () => {
      missingBtn.click();
    });
    expect(missingBtn.getAttribute("aria-expanded")).toBe("true");
    expect(h.slot("missing-window-panel")).not.toBeNull();

    // Switch back to All and live-filter via search input.
    await act(async () => {
      h.slot<HTMLButtonElement>("tab-all")!.click();
    });
    await h.setSearch("notepad");
    expect(h.slot("search-clear-btn")).not.toBeNull();
    expect(h.slot("screens-section")).toBeNull();
    const visibleWindowCards = h.container.querySelectorAll('[data-slot="windows-section"] [data-card-key]');
    expect(visibleWindowCards).toHaveLength(1);
    expect(visibleWindowCards[0]?.getAttribute("data-card-key")).toBe("window:300:6000:12");

    // Non-matching search shows empty-search state.
    await h.setSearch("nonexistent-app-xyz");
    expect(h.slot("empty-state")?.textContent).toContain("No windows match your filter.");
  });

  it("pairs window/screen audio defaults, shows late-discovered audio chip without silent flip, and respects audioTouchedByUser", async () => {
    const h = await renderPicker();
    const shareBtn = () => h.slot<HTMLButtonElement>("share-btn")!;
    const triggerLabel = () => h.slot("audio-trigger-label")?.textContent;

    // Nothing pre-selected on open.
    expect(shareBtn().disabled).toBe(true);
    expect(triggerLabel()).toBe("Video only");

    // Clicking a Window with matched audio auto-selects it and shows Matched badge.
    await act(async () => {
      h.card("window:200:5000:11").click();
    });
    expect(shareBtn().disabled).toBe(false);
    expect(triggerLabel()).toBe("Chrome");
    expect(h.slot("audio-matched-badge")).not.toBeNull();
    expect(h.slot("audio-hint-chip")).toBeNull();

    // Clicking a silent Window defaults to Video only + "No sound detected · Use system audio".
    await act(async () => {
      h.card("window:300:6000:12").click();
    });
    expect(triggerLabel()).toBe("Video only");
    expect(h.slot("audio-hint-chip")?.textContent).toBe("No sound detected \u00B7 Use system audio");

    // Late-discovered audio on silent window surfaces clickable "Sound detected · Include" chip without flipping ON!
    const withNewAudio = makeState();
    withNewAudio.videoCards[3] = {
      ...withNewAudio.videoCards[3]!,
      hasMatchedAudio: true,
      matchedAudioKey: "pid:6000:notepad",
    };
    withNewAudio.audioOptions.push(
      makeAudio({ key: "pid:6000:notepad", kind: "application", label: "Notepad", pid: 6000 }),
    );
    await h.pushState(withNewAudio);
    expect(triggerLabel()).toBe("Video only");
    expect(h.slot("audio-hint-chip")?.textContent).toBe("Sound detected \u00B7 Include");

    // Clicking a Screen defaults to Video only + "Include system audio" chip.
    await act(async () => {
      h.card("display:1:10").click();
    });
    expect(triggerLabel()).toBe("Video only");
    expect(h.slot("audio-hint-chip")?.textContent).toBe("Include system audio");

    // Clicking "Include system audio" marks audioTouchedByUser = true.
    await act(async () => {
      h.slot<HTMLButtonElement>("audio-hint-chip")!.click();
    });
    expect(triggerLabel()).toBe("System audio (Excludes call)");
    expect(h.slot("audio-hint-chip")).toBeNull();

    // Switching back to matched-audio Window MUST NOT overwrite user's System audio choice.
    await act(async () => {
      h.card("window:200:5000:11").click();
    });
    expect(triggerLabel()).toBe("System audio (Excludes call)");
  });

  it("opens upward audio listbox with background refreshAudio, preserves mute memory, and locks Win10 < 20348 to Video only", async () => {
    const h = await renderPicker();
    const combobox = () => h.slot<HTMLButtonElement>("audio-combobox")!;
    const muteBtn = () => h.slot<HTMLButtonElement>("audio-mute-btn")!;
    const triggerLabel = () => h.slot("audio-trigger-label")?.textContent;

    await act(async () => {
      h.card("window:200:5000:11").click();
    });
    await act(async () => {
      combobox().click();
    });
    expect(combobox().getAttribute("aria-expanded")).toBe("true");
    expect(h.container.querySelector("#picker-audio-listbox")).not.toBeNull();
    expect(h.api.refreshAudio).toHaveBeenCalledTimes(1);

    // Background audio refresh updates listbox without closing it or resetting selection; matched app pinned first.
    await h.pushState(makeState());
    expect(h.container.querySelector("#picker-audio-listbox")).not.toBeNull();
    const optionTitles = Array.from(
      h.container.querySelectorAll('[data-slot="audio-option-title"]'),
    ).map((node) => node.textContent);
    expect(optionTitles).toEqual(["Video only", "System audio", "Chrome", "Spotify"]);

    // Choose Spotify from the listbox.
    const spotifyOption = h.container.querySelector<HTMLButtonElement>(
      '[data-audio-key="pid:7000:spotify"]',
    )!;
    await act(async () => {
      spotifyOption.click();
    });
    expect(h.container.querySelector("#picker-audio-listbox")).toBeNull();
    expect(triggerLabel()).toBe("Spotify");

    // Mute toggle switches to Video only and remembers Spotify on unmute.
    await act(async () => {
      muteBtn().click();
    });
    expect(triggerLabel()).toBe("Video only");
    expect(muteBtn().getAttribute("aria-pressed")).toBe("false");
    await act(async () => {
      muteBtn().click();
    });
    expect(triggerLabel()).toBe("Spotify");
    expect(muteBtn().getAttribute("aria-pressed")).toBe("true");

    // Windows 10 < 20348 locks Audio Dock to Video only and shows unavailable note.
    await h.pushState(
      makeState({
        audioSupported: false,
        audioUnavailableReason: "System & app audio require Windows 11 or Windows 10 build 20348+.",
      }),
    );
    expect(muteBtn().disabled).toBe(true);
    expect(combobox().disabled).toBe(true);
    expect(triggerLabel()).toBe("Video only");
    expect(h.slot("audio-unavailable-note")?.textContent).toMatch(/20348/);
  });

  it("defers card removals and insertions during pointerdown until pointerup", async () => {
    const h = await renderPicker();
    const windowKeys = () =>
      Array.from(
        h.container.querySelectorAll('[data-slot="windows-section"] [data-card-key]'),
      ).map((node) => node.getAttribute("data-card-key"));
    expect(windowKeys()).toEqual(["window:200:5000:11", "window:300:6000:12"]);

    await act(async () => {
      document.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });

    await h.pushState(
      makeState({
        videoCards: [
          makeCard({ key: "display:1:10", kind: "screen", title: "Display 1", isPrimary: true }),
          makeCard({ key: "window:400:7000:13", kind: "window", title: "Brand New Window" }),
          makeCard({ key: "window:300:6000:12", kind: "window", title: "Untitled - Notepad" }),
        ],
      }),
    );

    // While pointer is held down, cards MUST NOT shift, vanish, or insert ahead of cursor!
    expect(windowKeys()).toEqual(["window:200:5000:11", "window:300:6000:12"]);

    await act(async () => {
      window.dispatchEvent(new Event("pointerup"));
    });
    expect(windowKeys()).toEqual(["window:400:7000:13", "window:300:6000:12"]);
  });

  it("enforces 350ms grace on double-click and confirms immediately with matched audio after grace elapses", async () => {
    vi.useFakeTimers();
    const h = await renderPicker(makeState({ graceRemainingMs: 350 }));
    const chromeCard = h.card("window:200:5000:11");

    await act(async () => {
      chromeCard.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(h.api.confirm).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await act(async () => {
      chromeCard.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(h.api.confirm).toHaveBeenCalledExactlyOnceWith({
      videoKey: "window:200:5000:11",
      audioKey: "pid:5002:chrome",
    });
  });

  it("renders Switch mode with Live badge, Switch stream CTA, Stop screen share action, and Starting state", async () => {
    const h = await renderPicker(
      makeState({
        mode: "switch",
        activeSourceKey: "window:200:5000:11",
        videoCards: makeState().videoCards.map((card) => ({
          ...card,
          isLive: card.key === "window:200:5000:11",
        })),
      }),
    );

    expect(h.container.querySelector("#picker-title")?.textContent).toBe("Switch screen share");
    expect(h.slot("share-btn-label")?.textContent).toBe("Switch stream");
    const stopBtn = h.slot<HTMLButtonElement>("stop-sharing-btn")!;
    expect(stopBtn).not.toBeNull();
    expect(h.card("window:200:5000:11").querySelector('[data-slot="card-live-badge"]')).not.toBeNull();

    await act(async () => {
      stopBtn.click();
    });
    expect(h.api.stopSharing).toHaveBeenCalledTimes(1);

    await h.pushState(makeState({ mode: "switch", phase: "starting" }));
    const shareBtn = h.slot<HTMLButtonElement>("share-btn")!;
    expect(shareBtn.disabled).toBe(true);
    expect(shareBtn.getAttribute("aria-busy")).toBe("true");
    expect(h.slot("share-btn-label")?.textContent).toBe("Starting...");
    expect(h.slot("share-spinner")).not.toBeNull();
  });

  it("supports roving tabindex, keyboard navigation, M/F5/slash shortcuts, layered Escape, Tab trap, and backdrop cancel", async () => {
    const h = await renderPicker();
    const cards = () =>
      Array.from(h.container.querySelectorAll<HTMLButtonElement>("[data-card-key]"));
    expect(cards().map((c) => c.tabIndex)).toEqual([0, -1, -1, -1]);

    await act(async () => {
      cards()[0]!.focus();
    });
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.activeElement).toBe(cards()[1]);
    expect(cards().map((c) => c.tabIndex)).toEqual([-1, 0, -1, -1]);

    // Space selects focused card (display:2:20).
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    });
    expect(cards()[1]!.getAttribute("aria-selected")).toBe("true");

    // ArrowRight to Chrome (unselected): first Enter selects Chrome; second Enter confirms with Chrome audio!
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.activeElement).toBe(cards()[2]);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(cards()[2]!.getAttribute("aria-selected")).toBe("true");
    expect(h.api.confirm).not.toHaveBeenCalled();

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(h.api.confirm).toHaveBeenCalledExactlyOnceWith({
      videoKey: "window:200:5000:11",
      audioKey: "pid:5002:chrome",
    });

    // M toggles mute; F5 triggers manual refresh; "/" focuses search input.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "m", bubbles: true }));
    });
    expect(h.slot("audio-trigger-label")?.textContent).toBe("Video only");

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true }));
    });
    expect(h.api.refresh).toHaveBeenCalledTimes(1);

    const searchInput = h.slot<HTMLInputElement>("search-input")!;
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
    });
    expect(document.activeElement).toBe(searchInput);

    // M while search is focused must NOT toggle mute.
    await h.setSearch("chrome");
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "m", bubbles: true }));
    });
    expect(h.slot("audio-trigger-label")?.textContent).toBe("Video only");

    // Open audio listbox -> pressing Escape directly on the listbox closes ONLY the listbox
    // (never double-firing on document to clear search or cancel).
    await act(async () => {
      h.slot<HTMLButtonElement>("audio-combobox")!.click();
    });
    const listbox = h.container.querySelector("#picker-audio-listbox")!;
    expect(listbox).not.toBeNull();

    await act(async () => {
      listbox.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(h.container.querySelector("#picker-audio-listbox")).toBeNull();
    expect(searchInput.value).toBe("chrome");
    expect(h.api.cancel).not.toHaveBeenCalled();

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(searchInput.value).toBe("");
    expect(h.api.cancel).not.toHaveBeenCalled();

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(h.api.cancel).toHaveBeenCalledTimes(1);

    // Clicking the audio combobox (which stops click propagation) must NOT poison a subsequent backdrop click.
    await act(async () => {
      const combobox = h.slot<HTMLButtonElement>("audio-combobox")!;
      combobox.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      combobox.click();
    });
    await act(async () => {
      const backdrop = h.slot("picker-backdrop")!;
      backdrop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      backdrop.click();
    });
    expect(h.api.cancel).toHaveBeenCalledTimes(2);

    // Dragging from inside dialog onto backdrop does NOT cancel picker.
    await act(async () => {
      h.container.querySelector('[role="dialog"]')!.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true }),
      );
      h.slot("picker-backdrop")!.click();
    });
    expect(h.api.cancel).toHaveBeenCalledTimes(2);

    // Tab cycles focus inside the modal (last -> first, Shift+Tab first -> last).
    const focusables = Array.from(
      h.container.querySelectorAll<HTMLElement>(
        '[role="dialog"] button:not([disabled]), [role="dialog"] input:not([disabled])',
      ),
    ).filter((el) => el.tabIndex >= 0);
    expect(focusables.length).toBeGreaterThan(1);
    const firstFocusable = focusables[0]!;
    const lastFocusable = focusables.at(-1)!;
    await act(async () => {
      lastFocusable.focus();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    });
    expect(document.activeElement).toBe(firstFocusable);
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(lastFocusable);
  });

  it("shows vanished video/audio warnings and wires PermissionDenied View screens inline action", async () => {
    const h = await renderPicker();

    await act(async () => {
      h.card("window:200:5000:11").click();
    });
    expect(h.slot("audio-trigger-label")?.textContent).toBe("Chrome");

    // Selected audio app exits -> resets to Video only + warning notice.
    await h.pushState(
      makeState({
        audioOptions: makeState().audioOptions.filter((o) => o.key !== "pid:5002:chrome"),
      }),
    );
    expect(h.slot("audio-trigger-label")?.textContent).toBe("Video only");
    expect(h.slot("status-slot")?.textContent).toMatch(/Chrome.*Video only/i);

    // Selected video window closes -> clears selection + shows vanished-window warning.
    await h.pushState(
      makeState({
        videoCards: makeState().videoCards.filter((c) => c.key !== "window:200:5000:11"),
      }),
    );
    expect(h.slot<HTMLButtonElement>("share-btn")!.disabled).toBe(true);
    expect(h.slot("status-slot")?.textContent).toMatch(/closed or was minimized/i);

    // PermissionDenied inline error with "View screens" button switches filter to Screens.
    await act(async () => {
      h.slot<HTMLButtonElement>("tab-windows")!.click();
    });
    await h.pushState(
      makeState({
        status: {
          variant: "error",
          message: "Screen capture permission was denied.",
          action: "view-screens",
        },
      }),
    );
    const actionBtn = h.slot<HTMLButtonElement>("status-action-btn")!;
    expect(actionBtn).not.toBeNull();
    expect(actionBtn.textContent).toBe("View screens");
    await act(async () => {
      actionBtn.click();
    });
    expect(h.slot("tab-screens")?.getAttribute("aria-selected")).toBe("true");
    expect(h.slot("screens-section")).not.toBeNull();
    expect(h.slot("windows-section")).toBeNull();
  });

  it("shows Wave 1 thumbnail skeletons and Audio Dock loading skeleton, then transitions cleanly to previews and audio combobox with zero inline styles", async () => {
    const wave1Cards = makeState().videoCards.map((card) => ({
      ...card,
      thumbnailDataUrl: null,
      appIconDataUrl: null,
      hasMatchedAudio: false,
      matchedAudioKey: null,
    }));
    const h = await renderPicker(
      makeState({
        phase: "ready",
        hasLoadedVideo: true,
        hasLoadedPreviews: false,
        hasLoadedAudio: false,
        videoCards: wave1Cards,
        audioOptions: [],
      }),
    );

    // Cards are already visible in Wave 1 with per-card thumbnail skeletons & Audio Dock skeleton.
    expect(h.container.querySelectorAll('[data-slot="card-thumbnail-skeleton"]').length).toBe(wave1Cards.length);
    expect(h.slot("audio-loading-skeleton")).not.toBeNull();
    expect(h.slot("audio-combobox")).toBeNull();
    expect(h.container.querySelectorAll("[style]").length).toBe(0);

    // Wave 2 + 3: previews and audio options arrive smoothly.
    await h.pushState(
      makeState({
        phase: "ready",
        hasLoadedVideo: true,
        hasLoadedPreviews: true,
        hasLoadedAudio: true,
      }),
    );
    expect(h.slot("audio-loading-skeleton")).toBeNull();
    expect(h.slot("audio-combobox")).not.toBeNull();
    expect(h.container.querySelectorAll("[style]").length).toBe(0);
  });

  it("keeps auto-matching active after toggling the mute/unmute button (including enabling audio before picking a window)", async () => {
    const stateWithTwoMatchedWindows = makeState({
      videoCards: [
        makeCard({ key: "display:1:10", kind: "screen", title: "Display 1", isPrimary: true }),
        makeCard({
          key: "window:200:5000:11",
          kind: "window",
          title: "YouTube - Google Chrome",
          hasMatchedAudio: true,
          matchedAudioKey: "pid:5002:chrome",
        }),
        makeCard({
          key: "window:300:7000:12",
          kind: "window",
          title: "Spotify Premium",
          hasMatchedAudio: true,
          matchedAudioKey: "pid:7000:spotify",
        }),
      ],
    });
    const h = await renderPicker(stateWithTwoMatchedWindows);
    const muteBtn = () => h.slot<HTMLButtonElement>("audio-mute-btn")!;
    const triggerLabel = () => h.slot("audio-trigger-label")?.textContent;

    // 1) Picker opens at Video only; clicking enable audio before picking any card selects System audio,
    //    then clicking a matched window STILL auto-selects that window's matched audio.
    expect(triggerLabel()).toBe("Video only");
    await act(async () => {
      muteBtn().click();
    });
    expect(triggerLabel()).toBe("System audio (Excludes call)");
    await act(async () => {
      h.card("window:200:5000:11").click();
    });
    expect(triggerLabel()).toBe("Chrome");
    expect(h.slot("audio-matched-badge")).not.toBeNull();

    // Clicking a screen after explicitly enabling audio keeps System audio active.
    await act(async () => {
      h.card("display:1:10").click();
    });
    expect(triggerLabel()).toBe("System audio (Excludes call)");

    // Clicking another matched window auto-selects its matched audio.
    await act(async () => {
      h.card("window:300:7000:12").click();
    });
    expect(triggerLabel()).toBe("Spotify");

    // 2) Muting on Spotify keeps audio muted when switching to Chrome, then unmuting selects Chrome (not stale Spotify)
    //    and resumes auto-matching on subsequent window switches.
    await act(async () => {
      muteBtn().click();
    });
    expect(triggerLabel()).toBe("Video only");
    await act(async () => {
      h.card("window:200:5000:11").click();
    });
    expect(triggerLabel()).toBe("Video only");
    await act(async () => {
      muteBtn().click();
    });
    expect(triggerLabel()).toBe("Chrome");
    await act(async () => {
      h.card("window:300:7000:12").click();
    });
    expect(triggerLabel()).toBe("Spotify");
  });
});
