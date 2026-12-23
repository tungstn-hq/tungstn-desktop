import {
  getDisplayMediaCaptureConfig,
  listApplicationAudioStreams,
  listDisplayMediaSources,
  setDisplayMediaCaptureMode,
  setDisplayMediaSourceSelection,
  type ApplicationAudioStreamInfo,
  type DisplayMediaCaptureConfig,
  type DisplayMediaSourceInfo,
  type NativeScreenShareSelectionScope,
} from "@/core/platform/display-media";

export type {
  ApplicationAudioStreamInfo,
  DisplayMediaSourceInfo,
} from "@/core/platform/display-media";

export type ScreenCaptureAudioMode = "none" | "system" | "input" | "application";

export interface ScreenCapturePreparationOptions {
  pickerAttemptId?: string;
  applicationAudioStreamId?: string;
  audioMode?: ScreenCaptureAudioMode;
  displaySourceId?: string;
  displaySourceAppBundleId?: string | null;
}

export interface ScreenCapturePlatform {
  readonly usesCustomSourcePicker: boolean;
  readonly supportsApplicationAudioSelection: boolean;
  listSources(): Promise<DisplayMediaSourceInfo[]>;
  listApplicationAudioStreams(): Promise<ApplicationAudioStreamInfo[]>;
  prepareDisplayMedia(options: ScreenCapturePreparationOptions): Promise<void>;
}

class DefaultScreenCapturePlatform implements ScreenCapturePlatform {
  readonly usesCustomSourcePicker = false;
  readonly supportsApplicationAudioSelection = true;

  async listSources(): Promise<DisplayMediaSourceInfo[]> {
    return listDisplayMediaSources();
  }

  async listApplicationAudioStreams(): Promise<ApplicationAudioStreamInfo[]> {
    return listApplicationAudioStreams();
  }

  async prepareDisplayMedia(): Promise<void> {}
}

class ElectronSourceAwareScreenCapturePlatform implements ScreenCapturePlatform {
  readonly usesCustomSourcePicker = true;
  constructor(private readonly nativeScope?: NativeScreenShareSelectionScope | string, readonly supportsApplicationAudioSelection = false) {}

  async listSources(): Promise<DisplayMediaSourceInfo[]> {
    return listDisplayMediaSources(this.nativeScope);
  }

  async listApplicationAudioStreams(): Promise<ApplicationAudioStreamInfo[]> {
    return this.supportsApplicationAudioSelection ? listApplicationAudioStreams() : [];
  }

  async prepareDisplayMedia(
    options: ScreenCapturePreparationOptions,
  ): Promise<void> {
    await setDisplayMediaCaptureMode("custom");
    if (!options.displaySourceId) {
      throw new Error("Choose a screen or window to share.");
    }
    if (options.audioMode === "system") {
      installDisplayMediaAudioHints(options.displaySourceId);
    } else {
      restorePatchedDisplayMedia();
    }
    await setDisplayMediaSourceSelection({
      sourceId: options.displaySourceId,
      ...(options.pickerAttemptId && { pickerAttemptId: options.pickerAttemptId }),
      ...(options.audioMode === "application" && { applicationAudioStreamId: options.applicationAudioStreamId }),
      includeAudio: options.audioMode === "system",
      appBundleId: options.displaySourceAppBundleId ?? null,
    });
  }
}

let restoreDisplayMedia: (() => void) | null = null;

function restorePatchedDisplayMedia(): void {
  restoreDisplayMedia?.();
}

function isSystemLoopbackAudioTrack(track: MediaStreamTrack): boolean {
  const label = track.label.trim().toLowerCase();
  const deviceId = track.getSettings().deviceId?.trim().toLowerCase();
  return (
    label === "system audio" ||
    (deviceId === "loopback" && label !== "application audio")
  );
}

function assertSafeSourceAudio(
  stream: MediaStream,
  displaySourceId?: string,
): void {
  const selectedEntireScreen =
    displaySourceId?.startsWith("screen:") === true ||
    (!displaySourceId &&
      stream.getVideoTracks()[0]?.getSettings().displaySurface === "monitor");
  if (selectedEntireScreen) return;
  if (!stream.getAudioTracks().some(isSystemLoopbackAudioTrack)) return;
  for (const track of stream.getTracks()) {
    track.stop();
  }
  throw new Error(
    "The selected window returned full system audio instead of application audio. Choose another window or use Input device audio.",
  );
}

function installDisplayMediaAudioHints(displaySourceId?: string): void {
  restorePatchedDisplayMedia();
  const mediaDevices = navigator.mediaDevices;
  const originalGetDisplayMedia = mediaDevices?.getDisplayMedia;
  if (!originalGetDisplayMedia) return;

  const boundGetDisplayMedia = originalGetDisplayMedia.bind(mediaDevices);
  restoreDisplayMedia = () => {
    mediaDevices.getDisplayMedia = originalGetDisplayMedia;
    restoreDisplayMedia = null;
  };

  mediaDevices.getDisplayMedia = async (options?: DisplayMediaStreamOptions) => {
    restoreDisplayMedia?.();
    const patchedOptions = {
      ...(options ?? {}),
      systemAudio: "include",
      windowAudio: "window",
    } as DisplayMediaStreamOptions & {
      systemAudio: "include";
      windowAudio: "window";
    };
    const stream = await boundGetDisplayMedia(patchedOptions);
    assertSafeSourceAudio(stream, displaySourceId);
    return stream;
  };
}

export async function getScreenCapturePlatform(pickerAttemptId?: string): Promise<ScreenCapturePlatform> {
  const config: DisplayMediaCaptureConfig =
    await getDisplayMediaCaptureConfig();
  return config?.supportsNativeSystemPicker || config?.useCustomSourcePicker
    ? new ElectronSourceAwareScreenCapturePlatform(pickerAttemptId, !config.supportsNativeSystemPicker)
    : new DefaultScreenCapturePlatform();
}

/** Native selection uses the same thumbnails without invoking browser getDisplayMedia. */
export function getNativeSelectedScreenCapturePlatform(
  scope: NativeScreenShareSelectionScope,
): ScreenCapturePlatform {
  return new ElectronSourceAwareScreenCapturePlatform(scope);
}
