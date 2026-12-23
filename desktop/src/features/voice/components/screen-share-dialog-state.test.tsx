// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DisplayMediaSourceInfo } from "@/core/platform/display-media";
import type { VoipScreenShareCapabilities } from "@/core/types";
import { useScreenShareDialogController, type ScreenShareDialogController } from "./screen-share-dialog-state";

const mocks = vi.hoisted(() => ({
  capabilities: vi.fn(), sources: vi.fn(), audio: vi.fn(), release: vi.fn(async () => undefined),
  captureConfig: vi.fn(async () => ({ captureMode: "custom" as const, supportsNativeSystemPicker: true, useCustomSourcePicker: true, usesTrustedNativePickerWindow: false })),
  browserPlatform: vi.fn(), nativePlatform: vi.fn(), start: vi.fn(async (): Promise<void> => undefined), close: vi.fn(),
}));
vi.mock("@/core/bridge/voip", () => ({ getNativeScreenShareCapabilities: mocks.capabilities }));
vi.mock("@/core/platform/display-media", () => ({
  getDisplayMediaCaptureConfig: mocks.captureConfig,
  listNativeScreenAudioCandidates: mocks.audio,
  releaseNativeScreenShareSources: mocks.release,
}));
vi.mock("@/hooks/use-audio-devices", () => ({ useAudioDeviceInventory: () => ({ inputs: [] }) }));
vi.mock("../media/screen-capture-platform", () => ({ getScreenCapturePlatform: mocks.browserPlatform, getNativeSelectedScreenCapturePlatform: mocks.nativePlatform }));

function capabilities(backend: VoipScreenShareCapabilities["backend"] = "windows_graphics_capture"): VoipScreenShareCapabilities {
  return { backend, capture_available: true, source_types: ["monitor", "window"],
    detected_hardware_codecs: ["h264"], publishable_hardware_codecs: ["h264"], publishable_software_codecs: [],
    hardware_zero_copy_eligible: false, e2ee_supported: true, portal_interface_version: null, unavailable_reason: null };
}
function source(id: string, reference: string): DisplayMediaSourceInfo {
  return { id, nativeSourceReference: reference, name: id, kind: "window", displayId: null,
    displayFrequency: 60, thumbnailDataUrl: null, appIconDataUrl: null, appBundleId: null };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("native screen-share picker transaction", () => {
  let root: Root;
  let container: HTMLDivElement;
  let controller: ScreenShareDialogController;
  function Harness({ sessionId, open = true }: { sessionId: string; open?: boolean }) {
    controller = useScreenShareDialogController({ open, nativeCapture: true, nativeSessionId: sessionId, onOpenChange: mocks.close, onStart: mocks.start });
    return null;
  }
  async function render(sessionId = "room-1", open = true) {
    await act(async () => root.render(<Harness sessionId={sessionId} open={open} />));
  }
  beforeEach(() => {
    vi.resetAllMocks();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    mocks.capabilities.mockResolvedValue(capabilities());
    mocks.captureConfig.mockResolvedValue({ captureMode: "custom", supportsNativeSystemPicker: true, useCustomSourcePicker: true, usesTrustedNativePickerWindow: false });
    mocks.sources.mockResolvedValue([source("first-window", "ref-1"), source("second-window", "ref-2")]);
    mocks.audio.mockResolvedValue([]);
    mocks.nativePlatform.mockReturnValue({ usesCustomSourcePicker: true, supportsApplicationAudioSelection: false, listSources: mocks.sources });
    mocks.release.mockResolvedValue(undefined);
    mocks.start.mockResolvedValue(undefined);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it("updates titles and thumbnails in place without resetting the selection", async () => {
    vi.useFakeTimers();
    await render();
    await act(async () => controller!.setDisplaySourceId("second-window"));
    const updated = { ...source("second-window", "ref-2"), name: "New browser tab", thumbnailDataUrl: "data:image/png;base64,new-preview" };
    mocks.sources.mockResolvedValueOnce([updated, source("first-window", "ref-1"), source("new-window", "ref-3")]);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(controller!.displaySources.map((item) => item.id)).toEqual(["first-window", "second-window", "new-window"]);
    expect(controller!.displaySources[1]).toEqual(updated);
    expect(controller!.displaySourceId).toBe("second-window");
    expect(controller!.canStart).toBe(true);
    expect(controller!.isLoadingDisplaySources).toBe(false);
  });

  it("clears a vanished selection without choosing another source", async () => {
    vi.useFakeTimers();
    await render();
    await act(async () => controller!.setDisplaySourceId("second-window"));
    mocks.sources.mockResolvedValue([source("first-window", "ref-1")]);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(controller!.displaySources.map((item) => item.id)).toEqual(["first-window"]);
    expect(controller!.displaySourceId).toBe("");
    expect(controller!.canStart).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(controller!.displaySourceId).toBe("");
  });

  it("keeps the picker usable during slow refreshes without overlapping requests", async () => {
    vi.useFakeTimers();
    await render();
    const pending = deferred<DisplayMediaSourceInfo[]>();
    mocks.sources.mockReturnValueOnce(pending.promise);
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    expect(mocks.sources).toHaveBeenCalledTimes(2);
    expect(controller!.displaySources).toHaveLength(2);
    expect(controller!.canStart).toBe(true);
    let manual!: Promise<void>;
    await act(async () => { manual = controller!.loadDisplaySources(); });
    expect(mocks.sources).toHaveBeenCalledTimes(2);
    await act(async () => { pending.resolve([source("first-window", "ref-1")]); await manual; });
    expect(controller!.displaySources).toHaveLength(1);
    await render("room-1", false);
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    expect(mocks.sources).toHaveBeenCalledTimes(2);
  });

  it("recovers from a transient background refresh failure", async () => {
    vi.useFakeTimers();
    await render();
    mocks.sources.mockRejectedValueOnce(new Error("Discovery temporarily unavailable"));
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(controller!.displaySources).toHaveLength(2);
    expect(controller!.error).toBe("Discovery temporarily unavailable");
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(controller!.error).toBeNull();
    expect(controller!.canStart).toBe(true);
  });

  it("ignores refresh completion after closing the picker", async () => {
    vi.useFakeTimers();
    await render();
    const pending = deferred<DisplayMediaSourceInfo[]>();
    mocks.sources.mockReturnValueOnce(pending.promise);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    await act(async () => controller!.handleOpenChange(false));
    await act(async () => {
      pending.resolve([source("late-window", "late-reference")]);
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(controller!.displaySources.map((item) => item.id)).toEqual(["first-window", "second-window"]);
    expect(mocks.sources).toHaveBeenCalledTimes(2);
  });

  it("pauses refreshes during startup and replaces an in-flight snapshot after failure", async () => {
    vi.useFakeTimers();
    await render();
    const pending = deferred<DisplayMediaSourceInfo[]>();
    mocks.sources.mockReturnValueOnce(pending.promise);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    const ready = deferred<void>();
    mocks.start.mockImplementationOnce(async () => { await ready.promise; throw new Error("Permission denied"); });
    let start!: Promise<void>;
    await act(async () => { start = controller!.start(); });
    await act(async () => {
      pending.resolve([source("late-window", "late-reference")]);
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(mocks.sources).toHaveBeenCalledTimes(2);
    expect(controller!.displaySources[0]?.id).toBe("first-window");
    mocks.sources.mockResolvedValue([source("first-window", "fresh-reference")]);
    await act(async () => { ready.resolve(); await start; });
    expect(mocks.sources).toHaveBeenCalledTimes(3);
    expect(controller!.displaySources[0]?.nativeSourceReference).toBe("fresh-reference");
    expect(controller!.error).toBe("Permission denied");
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(mocks.sources).toHaveBeenCalledTimes(4);
    expect(controller!.error).toBe("Permission denied");
  });

  it("uses macOS system picker without enumerating Electron thumbnails and closes after readiness", async () => {
    mocks.capabilities.mockResolvedValueOnce(capabilities("mac_screen_capture_kit"));
    await render();
    expect(controller!.nativeSystemPicker).toBe(true);
    expect(controller!.nativeAudioSupported).toBe(true);
    expect(controller!.screenCapturePlatform).toBeNull();
    expect(controller!.canStart).toBe(true);
    const scope = mocks.audio.mock.calls[0]![0];
    expect(scope).toEqual({ sessionId: "room-1", attemptId: expect.any(String) });
    expect(mocks.nativePlatform).not.toHaveBeenCalled();
    expect(mocks.sources).not.toHaveBeenCalled();
    expect(mocks.browserPlatform).not.toHaveBeenCalled();
    const ready = deferred<void>();
    mocks.start.mockReturnValueOnce(ready.promise);
    let start!: Promise<void>;
    await act(async () => { start = controller!.start(); });
    expect(mocks.close).not.toHaveBeenCalled();
    expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({
      nativeSourceReference: undefined, audioMode: "none", applicationAudioStreamId: undefined,
    }), expect.any(AbortSignal));
    await act(async () => { ready.resolve(); await start; });
    expect(mocks.close).toHaveBeenCalledWith(false);
  });

  it("closes cleanly without an error when the user cancels Apple's SCContentSharingPicker", async () => {
    mocks.capabilities.mockResolvedValueOnce(capabilities("mac_screen_capture_kit"));
    await render();
    mocks.start.mockRejectedValueOnce(new Error("native screen-share operation failed: Screen selection was cancelled."));
    await act(async () => controller!.start());
    expect(mocks.close).toHaveBeenCalledWith(false);
    expect(controller!.error).toBeNull();
  });

  it("offers macOS 14.2+ source audio beside the system picker and preserves selection across opaque-token refresh", async () => {
    mocks.capabilities.mockResolvedValueOnce(capabilities("mac_screen_capture_kit"));
    mocks.audio.mockResolvedValueOnce([
      {
        id: "ref-sys-1",
        kind: "system_output",
        label: "System audio (excluding Tungstn)",
        detail: "Excludes Tungstn call audio and notifications.",
        available: true,
        suggested: false,
        suggestion_reason: null,
        unavailable_reason: null,
      },
      {
        id: "ref-app-1",
        kind: "application",
        label: "Firefox",
        detail: null,
        available: true,
        suggested: true,
        suggestion_reason: "Active audio output",
        unavailable_reason: null,
      },
    ]);
    await render();
    expect(controller!.nativeSystemPicker).toBe(true);
    expect(controller!.nativeAudioSupported).toBe(true);
    const scope = mocks.audio.mock.calls[0]![0];
    expect(scope).toEqual({ sessionId: "room-1", attemptId: expect.any(String) });
    expect(mocks.sources).not.toHaveBeenCalled();
    expect(controller!.nativeAudioSourceId).toBe("ref-app-1");

    await act(async () => controller!.setNativeAudioSourceId("ref-sys-1"));
    // Refresh rotates opaque UUIDs in Electron main; matching (kind, label) preserves the user's choice.
    mocks.audio.mockResolvedValueOnce([
      {
        id: "ref-sys-2",
        kind: "system_output",
        label: "System audio (excluding Tungstn)",
        detail: "Excludes Tungstn call audio and notifications.",
        available: true,
        suggested: false,
        suggestion_reason: null,
        unavailable_reason: null,
      },
      {
        id: "ref-app-2",
        kind: "application",
        label: "Firefox",
        detail: null,
        available: true,
        suggested: true,
        suggestion_reason: "Active audio output",
        unavailable_reason: null,
      },
    ]);
    await act(async () => controller!.loadNativeAudioCandidates());
    expect(mocks.audio).toHaveBeenNthCalledWith(2, scope);
    expect(controller!.nativeAudioSourceId).toBe("ref-sys-2");

    await act(async () => controller!.start());
    expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({
      nativeSourceReference: undefined,
      audioMode: "application",
      applicationAudioStreamId: "ref-sys-2",
    }), expect.any(AbortSignal));
  });

  it("keeps macOS 12.3-14.1 video-only when SystemOutput is unavailable", async () => {
    mocks.capabilities.mockResolvedValueOnce(capabilities("mac_screen_capture_kit"));
    mocks.audio.mockResolvedValueOnce([
      {
        id: "macos:system",
        kind: "system_output",
        label: "System audio (excluding Tungstn)",
        detail: null,
        available: false,
        suggested: false,
        suggestion_reason: null,
        unavailable_reason: "Source audio requires macOS 14.2 or later.",
      },
    ]);
    await render();
    expect(controller!.nativeSystemPicker).toBe(true);
    expect(controller!.nativeAudioSupported).toBe(true);
    expect(controller!.nativeAudioCandidates).toEqual([
      expect.objectContaining({
        id: "macos:system",
        kind: "system_output",
        available: false,
        unavailable_reason: "Source audio requires macOS 14.2 or later.",
      }),
    ]);
    expect(controller!.nativeAudioSourceId).toBe("");
    expect(controller!.canStart).toBe(true);
    await act(async () => controller!.setNativeAudioSourceId("macos:system"));
    await act(async () => controller!.start());
    expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({
      nativeSourceReference: undefined,
      audioMode: "none",
      applicationAudioStreamId: undefined,
    }), expect.any(AbortSignal));
  });

  it("keeps macOS video sharing available when audio discovery fails", async () => {
    mocks.capabilities.mockResolvedValueOnce(capabilities("mac_screen_capture_kit"));
    mocks.audio.mockRejectedValueOnce(new Error("Audio discovery failed"));
    await render();
    expect(controller!.nativeSystemPicker).toBe(true);
    expect(controller!.nativeAudioSupported).toBe(true);
    expect(controller!.nativeAudioError).toBe("Audio discovery failed");
    expect(controller!.nativeAudioCandidates).toEqual([]);
    expect(controller!.nativeAudioSourceId).toBe("");
    expect(controller!.canStart).toBe(true);
    await act(async () => controller!.start());
    expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({
      nativeSourceReference: undefined,
      audioMode: "none",
      applicationAudioStreamId: undefined,
    }), expect.any(AbortSignal));
  });

  it("pauses background source polling while the window is unfocused", async () => {
    vi.useFakeTimers();
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      await render();
      expect(mocks.sources).toHaveBeenCalledTimes(1);
      hasFocus.mockReturnValue(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
      expect(mocks.sources).toHaveBeenCalledTimes(1);
      hasFocus.mockReturnValue(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(mocks.sources).toHaveBeenCalledTimes(2);
    } finally {
      hasFocus.mockRestore();
    }
  });

  it("retains the dialog and error when startup fails, then refreshes consumed source tokens", async () => {
    await render();
    mocks.start.mockRejectedValueOnce(new Error("Permission denied"));
    mocks.sources.mockResolvedValueOnce([source("first-window", "fresh-reference")]);
    await act(async () => controller!.start());
    expect(controller!.error).toBe("Permission denied");
    expect(controller!.isStarting).toBe(false);
    expect(controller!.displaySources[0]?.nativeSourceReference).toBe("fresh-reference");
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it("ignores source inventories completed after room/session replacement", async () => {
    const stale = deferred<DisplayMediaSourceInfo[]>();
    mocks.sources.mockReturnValueOnce(stale.promise);
    await render();
    await render("room-2");
    await act(async () => stale.resolve([source("stale-window", "stale-reference")]));
    expect(controller!.displaySources.map((item) => item.id)).toEqual(["first-window", "second-window"]);
    expect(mocks.release).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "room-1" }));
  });

  it("aborts an in-flight start on cancellation and ignores its late success", async () => {
    await render();
    const ready = deferred<void>();
    mocks.start.mockReturnValueOnce(ready.promise);
    let start!: Promise<void>;
    await act(async () => { start = controller!.start(); });
    const signal = (mocks.start.mock.calls[0] as unknown as [unknown, AbortSignal])[1];
    await act(async () => controller!.handleOpenChange(false));
    expect(signal.aborted).toBe(true);
    await act(async () => { ready.resolve(); await start; });
    expect(mocks.close).toHaveBeenCalledTimes(1);
    expect(mocks.release).toHaveBeenCalled();
  });

  it("leaves Linux on the portal path without asking Electron for a selected source", async () => {
    mocks.capabilities.mockResolvedValueOnce(capabilities("linux_portal_pipe_wire"));
    await render();
    expect(controller!.nativeSystemPicker).toBe(true);
    expect(controller!.canStart).toBe(true);
    const scope = mocks.audio.mock.calls[0]![0];
    expect(scope).toEqual({ sessionId: "room-1", attemptId: expect.any(String) });
    await act(async () => controller!.loadNativeAudioCandidates());
    expect(mocks.audio).toHaveBeenNthCalledWith(2, scope);
    expect(mocks.sources).not.toHaveBeenCalled();
    await act(async () => controller!.start());
    expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ nativeSourceReference: undefined }), expect.any(AbortSignal));
  });

  it("offers Windows source audio beside selected video and forwards only the chosen audio source", async () => {
    mocks.capabilities.mockResolvedValueOnce(capabilities("windows_graphics_capture"));
    mocks.audio.mockResolvedValueOnce([{ id: "application-1", kind: "application", label: "Test application", available: true, suggested: false }]);
    await render();
    expect(controller!.nativeSystemPicker).toBe(false);
    expect(controller!.nativeAudioSupported).toBe(true);
    const scope = mocks.nativePlatform.mock.calls[0]![0];
    expect(scope).toEqual({ sessionId: "room-1", attemptId: expect.any(String) });
    expect(mocks.audio).toHaveBeenCalledWith(scope);
    expect(controller!.nativeAudioSourceId).toBe("");
    await act(async () => {
      controller!.setDisplaySourceId("second-window");
      controller!.setNativeAudioSourceId("application-1");
    });
    await act(async () => controller!.start());
    expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({
      nativeSourceReference: "ref-2", audioMode: "application", applicationAudioStreamId: "application-1",
    }), expect.any(AbortSignal));
  });

  it("releases pending Linux audio discovery and ignores results after switching sessions", async () => {
    mocks.capabilities.mockResolvedValue(capabilities("linux_portal_pipe_wire"));
    const pending = deferred<unknown[]>();
    mocks.audio.mockReturnValueOnce(pending.promise);
    await render();
    const oldScope = mocks.audio.mock.calls[0]![0];
    await render("room-2");
    const nextScope = mocks.audio.mock.calls[1]![0];
    expect(mocks.release).toHaveBeenCalledWith(oldScope);
    expect(nextScope.sessionId).toBe("room-2");
    expect(nextScope.attemptId).not.toEqual(oldScope.attemptId);
    await act(async () => pending.resolve([{ id: "stale", available: true, suggested: true }]));
    expect(controller!.nativeAudioCandidates).toEqual([]);
    expect(controller!.nativeAudioSourceId).toBe("");
  });

  it("keeps controls enabled during quiet background native audio refresh and reconciles rotated UUIDs before start", async () => {
    mocks.capabilities.mockResolvedValueOnce(capabilities("linux_portal_pipe_wire"));
    const initial = deferred<unknown[]>();
    mocks.audio.mockReturnValueOnce(initial.promise);
    await render();
    expect(controller!.isLoadingNativeAudio).toBe(true);
    expect(controller!.hasLoadedNativeAudio).toBe(false);
    expect(controller!.canStart).toBe(false);

    await act(async () => {
      initial.resolve([
        {
          id: "ref-ff-1",
          kind: "application",
          label: "Firefox",
          detail: "YouTube",
          available: true,
          suggested: true,
          suggestion_reason: "Playing audio",
          unavailable_reason: null,
        },
      ]);
      await initial.promise;
    });
    expect(controller!.isLoadingNativeAudio).toBe(false);
    expect(controller!.hasLoadedNativeAudio).toBe(true);
    expect(controller!.canStart).toBe(true);
    expect(controller!.nativeAudioSourceId).toBe("ref-ff-1");

    const bgRefresh = deferred<unknown[]>();
    mocks.audio.mockReturnValueOnce(bgRefresh.promise);
    let refreshing!: Promise<void>;
    await act(async () => {
      refreshing = controller!.loadNativeAudioCandidates(undefined, true);
    });
    // Quiet background refresh keeps loading=false and canStart=true.
    expect(controller!.isLoadingNativeAudio).toBe(false);
    expect(controller!.hasLoadedNativeAudio).toBe(true);
    expect(controller!.canStart).toBe(true);

    // Starting while background refresh is in flight waits for rotated UUID reconciliation.
    let startPromise!: Promise<void>;
    await act(async () => {
      startPromise = controller!.start();
    });
    expect(mocks.start).not.toHaveBeenCalled();

    await act(async () => {
      bgRefresh.resolve([
        {
          id: "ref-ff-2",
          kind: "application",
          label: "Firefox",
          detail: "YouTube",
          available: true,
          suggested: true,
          suggestion_reason: "Playing audio",
          unavailable_reason: null,
        },
      ]);
      await refreshing;
      await startPromise;
    });
    expect(mocks.start).toHaveBeenCalledWith(
      expect.objectContaining({
        audioMode: "application",
        applicationAudioStreamId: "ref-ff-2",
      }),
      expect.any(AbortSignal),
    );
  });

  it("does not offer Share when only unqualified hardware was detected", async () => {
    mocks.capabilities.mockResolvedValueOnce({ ...capabilities(), publishable_hardware_codecs: [], unavailable_reason: "Encoder unavailable" });
    await render();
    expect(controller!.canStart).toBe(false);
    expect(controller!.error).toBe("Encoder unavailable");
    await act(async () => controller!.start());
    expect(mocks.start).not.toHaveBeenCalled();
  });
});
