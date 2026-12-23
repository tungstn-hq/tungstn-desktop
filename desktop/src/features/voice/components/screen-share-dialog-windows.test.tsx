// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScreenShareDialog } from "./screen-share-dialog";

const mocks = vi.hoisted(() => ({
  getDisplayMediaCaptureConfig: vi.fn(),
  listDisplayMediaSources: vi.fn(),
  listNativeScreenAudioCandidates: vi.fn(),
  onWindowsScreenSharePickerVisible: vi.fn(),
  releaseNativeScreenShareSources: vi.fn(async () => undefined),
  getNativeScreenShareCapabilities: vi.fn(),
  onStart: vi.fn(),
  onOpenChange: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? _key,
  }),
}));

vi.mock("@/core/platform/display-media", () => ({
  getDisplayMediaCaptureConfig: mocks.getDisplayMediaCaptureConfig,
  listDisplayMediaSources: mocks.listDisplayMediaSources,
  listNativeScreenAudioCandidates: mocks.listNativeScreenAudioCandidates,
  onWindowsScreenSharePickerVisible: mocks.onWindowsScreenSharePickerVisible,
  releaseNativeScreenShareSources: mocks.releaseNativeScreenShareSources,
}));

vi.mock("@/core/bridge/voip", () => ({
  getNativeScreenShareCapabilities: mocks.getNativeScreenShareCapabilities,
}));

vi.mock("@/hooks/use-audio-devices", () => ({
  useAudioDeviceInventory: () => ({ inputs: [] }),
}));

describe("Windows trusted native picker window routing in ScreenShareDialog", () => {
  let root: Root;
  let container: HTMLDivElement;

  let visibleListener: ((visible: boolean) => void) | null = null;

  beforeEach(() => {
    vi.resetAllMocks();
    visibleListener = null;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    mocks.getDisplayMediaCaptureConfig.mockResolvedValue({
      captureMode: "custom",
      supportsNativeSystemPicker: true,
      useCustomSourcePicker: true,
      usesTrustedNativePickerWindow: true,
    });
    mocks.onWindowsScreenSharePickerVisible.mockImplementation((cb: (visible: boolean) => void) => {
      visibleListener = cb;
      return () => {
        if (visibleListener === cb) visibleListener = null;
      };
    });
    mocks.releaseNativeScreenShareSources.mockResolvedValue(undefined);
    mocks.onStart.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("defers the cosmetic inert blur curtain until Electron signals the picker view is visible, renders no React Dialog, triggers onStart immediately, and unmounts curtain on close", async () => {
    let resolveStart!: () => void;
    mocks.onStart.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveStart = resolve;
      }),
    );

    await act(async () => {
      root.render(
        <ScreenShareDialog
          open
          nativeCapture
          nativeSessionId="room-1"
          isScreenSharing={false}
          onOpenChange={mocks.onOpenChange}
          onStart={mocks.onStart}
        />,
      );
    });

    // Blur curtain must NOT appear prematurely while WebContentsView is still loading.
    expect(container.querySelector('[data-slot="windows-screen-share-backdrop"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(mocks.listDisplayMediaSources).not.toHaveBeenCalled();
    expect(mocks.listNativeScreenAudioCandidates).not.toHaveBeenCalled();
    expect(mocks.getNativeScreenShareCapabilities).not.toHaveBeenCalled();
    expect(mocks.onStart).toHaveBeenCalledWith(
      { audioMode: "none", replace: false },
      expect.any(AbortSignal),
    );

    // Once Electron main attaches WebContentsView, the blur curtain fades in simultaneously.
    await act(async () => {
      visibleListener?.(true);
    });
    const curtain = container.querySelector('[data-slot="windows-screen-share-backdrop"]');
    expect(curtain).not.toBeNull();
    expect(curtain?.getAttribute("aria-hidden")).toBe("true");
    expect(curtain?.className).toContain("pointer-events-none");
    expect(curtain?.className).toContain("backdrop-blur-sm");
    expect(curtain?.className).toContain("animate-in");
    expect(curtain?.className).toContain("fade-in-0");

    await act(async () => {
      visibleListener?.(false);
    });
    expect(container.querySelector('[data-slot="windows-screen-share-backdrop"]')).toBeNull();

    await act(async () => {
      resolveStart();
    });
    expect(mocks.onOpenChange).toHaveBeenCalledWith(false);

    await act(async () => {
      root.render(
        <ScreenShareDialog
          open={false}
          nativeCapture
          nativeSessionId="room-1"
          isScreenSharing={false}
          onOpenChange={mocks.onOpenChange}
          onStart={mocks.onStart}
        />,
      );
    });
    expect(container.querySelector('[data-slot="windows-screen-share-backdrop"]')).toBeNull();
    expect(container.innerHTML).toBe("");
  });

  it.each([
    "Screen selection was cancelled.",
    "Screen sharing was stopped.",
  ])("passes replace=true when already sharing and closes cleanly on %s", async (message) => {
    mocks.onStart.mockRejectedValueOnce(new Error(message));

    await act(async () => {
      root.render(
        <ScreenShareDialog
          open
          nativeCapture
          nativeSessionId="room-1"
          isScreenSharing
          onOpenChange={mocks.onOpenChange}
          onStart={mocks.onStart}
        />,
      );
    });

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(mocks.onStart).toHaveBeenCalledWith(
      { audioMode: "none", replace: true },
      expect.any(AbortSignal),
    );
    expect(mocks.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("suppresses the React dialog without premature curtain while waiting for warm-up IPC, then shows curtain and starts once resolved", async () => {
    let resolveConfig!: (value: {
      captureMode: "custom";
      supportsNativeSystemPicker: boolean;
      useCustomSourcePicker: boolean;
      usesTrustedNativePickerWindow: boolean;
    }) => void;
    mocks.getDisplayMediaCaptureConfig.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveConfig = resolve;
      }),
    );

    await act(async () => {
      root.render(
        <ScreenShareDialog
          open={false}
          nativeCapture={false}
          nativeSessionId={undefined}
          isScreenSharing={false}
          onOpenChange={mocks.onOpenChange}
          onStart={mocks.onStart}
        />,
      );
    });

    await act(async () => {
      root.render(
        <ScreenShareDialog
          open
          nativeCapture
          nativeSessionId="room-1"
          isScreenSharing={false}
          onOpenChange={mocks.onOpenChange}
          onStart={mocks.onStart}
        />,
      );
    });

    expect(container.innerHTML).toBe("");
    expect(mocks.listDisplayMediaSources).not.toHaveBeenCalled();
    expect(mocks.getNativeScreenShareCapabilities).not.toHaveBeenCalled();
    expect(mocks.onStart).not.toHaveBeenCalled();

    await act(async () => {
      resolveConfig({
        captureMode: "custom",
        supportsNativeSystemPicker: true,
        useCustomSourcePicker: true,
        usesTrustedNativePickerWindow: true,
      });
    });

    expect(container.querySelector('[data-slot="windows-screen-share-backdrop"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(mocks.listDisplayMediaSources).not.toHaveBeenCalled();
    expect(mocks.getNativeScreenShareCapabilities).not.toHaveBeenCalled();
    expect(mocks.onStart).toHaveBeenCalledWith(
      { audioMode: "none", replace: false },
      expect.any(AbortSignal),
    );
    await act(async () => {
      visibleListener?.(true);
    });
    expect(container.querySelector('[data-slot="windows-screen-share-backdrop"]')).not.toBeNull();
    expect(mocks.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("never renders the Windows cosmetic blur curtain on macOS/Linux native or browser fallback", async () => {
    // 1) Non-Windows native (usesTrustedNativePickerWindow: false)
    mocks.getDisplayMediaCaptureConfig.mockResolvedValueOnce({
      captureMode: "native",
      supportsNativeSystemPicker: true,
      useCustomSourcePicker: false,
      usesTrustedNativePickerWindow: false,
    });
    mocks.getNativeScreenShareCapabilities.mockResolvedValueOnce({
      backend: "mac_screen_capture_kit",
      capture_available: true,
      publishable_hardware_codecs: ["h264"],
      publishable_software_codecs: [],
      unavailable_reason: null,
    });
    mocks.listNativeScreenAudioCandidates.mockResolvedValueOnce([]);

    await act(async () => {
      root.render(
        <ScreenShareDialog
          open
          nativeCapture
          nativeSessionId="room-mac"
          isScreenSharing={false}
          onOpenChange={mocks.onOpenChange}
          onStart={mocks.onStart}
        />,
      );
    });
    expect(container.querySelector('[data-slot="windows-screen-share-backdrop"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    // 2) Browser fallback (nativeCapture: false) even if config says Windows trusted picker
    mocks.listDisplayMediaSources.mockResolvedValueOnce([]);
    await act(async () => {
      root.render(
        <ScreenShareDialog
          open
          nativeCapture={false}
          isScreenSharing={false}
          onOpenChange={mocks.onOpenChange}
          onStart={mocks.onStart}
        />,
      );
    });
    expect(container.querySelector('[data-slot="windows-screen-share-backdrop"]')).toBeNull();
  });
});
