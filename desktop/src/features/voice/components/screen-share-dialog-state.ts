import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getNativeScreenShareCapabilities } from "@/core/bridge/voip";
import {
  getDisplayMediaCaptureConfig,
  listNativeScreenAudioCandidates,
  onWindowsScreenSharePickerVisible,
  releaseNativeScreenShareSources,
  type NativeScreenShareSelectionScope,
} from "@/core/platform/display-media";
import type { VoipScreenAudioCandidate, VoipScreenCaptureBackend } from "@/core/types";
import { useAudioDeviceInventory } from "@/hooks/use-audio-devices";
import {
  SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
} from "@/shared/audio-device-service";
import {
  getScreenCapturePlatform,
  getNativeSelectedScreenCapturePlatform,
  type ApplicationAudioStreamInfo,
  type DisplayMediaSourceInfo,
  type ScreenCapturePlatform,
} from "../media/screen-capture-platform";
import type { ScreenShareAudioMode, ScreenShareOptions } from "../state/voice-store";
import { nativeScreenSharePickerMode } from "../media/native-screen-share";
import { screenShareApplicationAudioOptions, screenShareInputOptions } from "./screen-share-dialog-options";

interface PickerAttempt {
  cancellation: AbortController;
  active: boolean;
  starting: boolean;
  startInvoked: boolean;
  scope?: NativeScreenShareSelectionScope;
  webAttemptId?: string;
  sourceLoad: number;
  sourceRequest?: Promise<void>;
  hasLoadedSources: boolean;
  audioLoad: number;
  nativeAudioLoad: number;
  nativeAudioRequest?: Promise<void>;
  hasLoadedNativeAudio: boolean;
}

interface UseScreenShareDialogControllerOptions {
  open: boolean;
  nativeCapture: boolean;
  nativeSessionId?: string;
  isScreenSharing?: boolean;
  onOpenChange: (open: boolean) => void;
  onStart: (options: ScreenShareOptions, signal: AbortSignal) => Promise<void>;
}

export interface ScreenShareSelectOption {
  value: string;
  label: string;
}

export interface ApplicationAudioSelectOption extends ScreenShareSelectOption {
  description: string;
}

function supportsNativeScreenAudio(backend: VoipScreenCaptureBackend): boolean {
  return (
    backend === "linux_portal_pipe_wire" ||
    backend === "windows_graphics_capture" ||
    backend === "mac_screen_capture_kit"
  );
}

function isScreenSelectionCancelled(caught: unknown): boolean {
  const message = caught instanceof Error ? caught.message : String(caught);
  return (
    message.includes("Screen selection was cancelled")
    || message.includes("Screen sharing was stopped.")
  );
}

function resolveRefreshedNativeAudioSourceId(
  previousCandidates: readonly VoipScreenAudioCandidate[],
  previousId: string,
  nextCandidates: readonly VoipScreenAudioCandidate[],
  firstLoad: boolean,
): string {
  if (firstLoad) {
    return nextCandidates.find((candidate) => candidate.available && candidate.suggested)?.id ?? "";
  }
  if (!previousId) return "";
  const exact = nextCandidates.find((candidate) => candidate.id === previousId && candidate.available);
  if (exact) return exact.id;
  const previous = previousCandidates.find((candidate) => candidate.id === previousId);
  if (!previous) return "";
  return nextCandidates.find(
    (candidate) =>
      candidate.available
      && candidate.kind === previous.kind
      && candidate.label === previous.label,
  )?.id ?? "";
}

export function useScreenShareDialogController({
  open,
  nativeCapture,
  nativeSessionId,
  isScreenSharing = false,
  onOpenChange,
  onStart,
}: UseScreenShareDialogControllerOptions) {
  const audioDevices = useAudioDeviceInventory();
  const attemptRef = useRef<PickerAttempt | null>(null);
  const onStartRef = useRef(onStart);
  onStartRef.current = onStart;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const isScreenSharingRef = useRef(isScreenSharing);
  isScreenSharingRef.current = isScreenSharing;
  const [trustedNativePickerWindow, setTrustedNativePickerWindow] = useState<boolean | null>(() => {
    if (typeof getDisplayMediaCaptureConfig !== "function") {
      return false;
    }
    return null;
  });
  const [trustedNativePickerVisible, setTrustedNativePickerVisible] = useState(false);
  const [nativePickerMode, setNativePickerMode] = useState<"selected" | "system" | "unavailable">("unavailable");
  const [nativeAudioSupported, setNativeAudioSupported] = useState(false);
  const [audioMode, setAudioMode] = useState<ScreenShareAudioMode>("none");
  const [audioInputDeviceId, setAudioInputDeviceId] = useState(
    SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
  );
  const [displaySources, setDisplaySources] = useState<
    DisplayMediaSourceInfo[]
  >([]);
  const [applicationAudioStreams, setApplicationAudioStreams] = useState<
    ApplicationAudioStreamInfo[]
  >([]);
  const [displaySourceId, setDisplaySourceId] = useState("");
  const [applicationAudioStreamId, setApplicationAudioStreamId] = useState("");
  const [nativeAudioCandidates, setNativeAudioCandidates] = useState<
    VoipScreenAudioCandidate[]
  >([]);
  const [nativeAudioSourceId, setNativeAudioSourceIdState] = useState("");
  const nativeAudioSelectionRef = useRef<{
    candidates: VoipScreenAudioCandidate[];
    sourceId: string;
  }>({ candidates: [], sourceId: "" });
  const setNativeAudioSourceId = useCallback((nextId: string) => {
    nativeAudioSelectionRef.current.sourceId = nextId;
    setNativeAudioSourceIdState(nextId);
  }, []);
  const [screenCapturePlatform, setScreenCapturePlatform] =
    useState<ScreenCapturePlatform | null>(null);
  const [isLoadingCapturePlatform, setIsLoadingCapturePlatform] =
    useState(false);
  const [isLoadingDisplaySources, setIsLoadingDisplaySources] = useState(false);
  const [displaySourcesError, setDisplaySourcesError] = useState<string | null>(null);
  const [isLoadingApplicationAudio, setIsLoadingApplicationAudio] =
    useState(false);
  const [isLoadingNativeAudio, setIsLoadingNativeAudio] = useState(false);
  const [hasLoadedNativeAudio, setHasLoadedNativeAudio] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [applicationAudioError, setApplicationAudioError] = useState<
    string | null
  >(null);
  const [nativeAudioError, setNativeAudioError] = useState<string | null>(null);

  const loadNativeAudioCandidates = useCallback(async (
    attempt = attemptRef.current,
    background = false,
  ) => {
    if (!attempt?.active || attempt.starting) return;
    if (attempt.nativeAudioRequest) return attempt.nativeAudioRequest;
    const load = ++attempt.nativeAudioLoad;
    const current = () =>
      attempt.active && !attempt.startInvoked && attempt.nativeAudioLoad === load;
    if (!attempt.scope) {
      nativeAudioSelectionRef.current = { candidates: [], sourceId: "" };
      setNativeAudioCandidates([]);
      setNativeAudioSourceId("");
      return;
    }
    const scope = attempt.scope;
    const silent = background && attempt.hasLoadedNativeAudio;
    if (!silent) {
      setIsLoadingNativeAudio(true);
      setNativeAudioError(null);
    }
    const request = (async () => {
      try {
        const candidates = await listNativeScreenAudioCandidates(scope);
        if (!current()) return;
        const firstLoad = !attempt.hasLoadedNativeAudio;
        attempt.hasLoadedNativeAudio = true;
        setHasLoadedNativeAudio(true);
        const nextSourceId = resolveRefreshedNativeAudioSourceId(
          nativeAudioSelectionRef.current.candidates,
          nativeAudioSelectionRef.current.sourceId,
          candidates,
          firstLoad,
        );
        nativeAudioSelectionRef.current = { candidates, sourceId: nextSourceId };
        setNativeAudioCandidates(candidates);
        setNativeAudioSourceIdState(nextSourceId);
        setNativeAudioError(null);
      } catch (caught) {
        if (!current()) return;
        nativeAudioSelectionRef.current = { candidates: [], sourceId: "" };
        setNativeAudioCandidates([]);
        setNativeAudioSourceIdState("");
        setNativeAudioError(
          caught instanceof Error ? caught.message : String(caught),
        );
      } finally {
        if (current() && !silent) setIsLoadingNativeAudio(false);
      }
    })();
    attempt.nativeAudioRequest = request;
    try {
      await request;
    } finally {
      if (attempt.nativeAudioRequest === request) attempt.nativeAudioRequest = undefined;
    }
  }, [setNativeAudioSourceId]);

  const loadDisplaySources = useCallback(async (
    platform = screenCapturePlatform,
    attempt = attemptRef.current,
    background = false,
  ) => {
    if (!platform?.usesCustomSourcePicker || !attempt?.active || attempt.starting) return;
    if (attempt.sourceRequest) return attempt.sourceRequest;
    const load = ++attempt.sourceLoad;
    const current = () => attempt.active && !attempt.starting && attempt.sourceLoad === load;
    if (!background) setIsLoadingDisplaySources(true);
    const request = (async () => {
      try {
        const listed = await platform.listSources();
        if (!current()) return;
        const sources = nativeCapture ? listed.filter((source) => source.nativeSourceReference) : listed;
        const firstLoad = !attempt.hasLoadedSources;
        attempt.hasLoadedSources = true;
        setDisplaySources((previous) => {
          // OS enumeration order can change when a window is focused. Update each
          // card in place, and append newly discovered windows after existing ones.
          const remaining = new Map(sources.map((source) => [source.id, source]));
          const ordered = previous.flatMap((source) => {
            const updated = remaining.get(source.id);
            remaining.delete(source.id);
            return updated ? [updated] : [];
          });
          return [...ordered, ...remaining.values()];
        });
        setDisplaySourceId((selected) => sources.some((source) => source.id === selected)
          ? selected : firstLoad ? sources[0]?.id ?? "" : "");
        setDisplaySourcesError(null);
      } catch (caught) {
        if (current()) setDisplaySourcesError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        if (current() && !background) setIsLoadingDisplaySources(false);
      }
    })();
    attempt.sourceRequest = request;
    try {
      await request;
    } finally {
      if (attempt.sourceRequest === request) attempt.sourceRequest = undefined;
    }
  }, [nativeCapture, screenCapturePlatform]);

  const loadApplicationAudioStreams = async (
    platform = screenCapturePlatform,
    attempt = attemptRef.current,
  ) => {
    if (!attempt?.active) return;
    const load = ++attempt.audioLoad;
    const current = () => attempt.active && attempt.audioLoad === load;
    if (!platform?.supportsApplicationAudioSelection) {
      setApplicationAudioStreams([]);
      setApplicationAudioStreamId("");
      return;
    }
    setIsLoadingApplicationAudio(true);
    setApplicationAudioError(null);
    try {
      const streams = await platform.listApplicationAudioStreams();
      if (!current()) return;
      setApplicationAudioStreams(streams);
      setApplicationAudioStreamId((current) =>
        streams.some((stream) => stream.id === current)
          ? current
          : streams[0]?.id ?? "",
      );
    } catch (caught) {
      if (!current()) return;
      setApplicationAudioError(
        caught instanceof Error ? caught.message : String(caught),
      );
    } finally {
      if (current()) setIsLoadingApplicationAudio(false);
    }
  };

  useEffect(() => {
    if (typeof getDisplayMediaCaptureConfig !== "function") {
      setTrustedNativePickerWindow(false);
      return;
    }
    let cancelled = false;
    void getDisplayMediaCaptureConfig()
      .then((config) => {
        if (!cancelled) {
          setTrustedNativePickerWindow(Boolean(config?.usesTrustedNativePickerWindow));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setTrustedNativePickerWindow(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!open || !nativeCapture || trustedNativePickerWindow !== true) {
      setTrustedNativePickerVisible(false);
      return;
    }
    if (typeof onWindowsScreenSharePickerVisible !== "function") {
      return;
    }
    return onWindowsScreenSharePickerVisible((visible) => {
      setTrustedNativePickerVisible(visible);
    });
  }, [nativeCapture, open, trustedNativePickerWindow]);

  useEffect(() => {
    if (!open) return;
    if (nativeCapture && trustedNativePickerWindow === null) return;
    if (nativeCapture && trustedNativePickerWindow === true) {
      const attempt: PickerAttempt = {
        cancellation: new AbortController(),
        active: true,
        starting: true,
        startInvoked: true,
        sourceLoad: 0,
        hasLoadedSources: false,
        audioLoad: 0,
        nativeAudioLoad: 0,
        hasLoadedNativeAudio: false,
      };
      attemptRef.current = attempt;
      setError(null);
      setIsStarting(true);
      void onStartRef.current(
        {
          audioMode: "none",
          replace: isScreenSharingRef.current,
        },
        attempt.cancellation.signal,
      )
        .then(() => {
          attempt.starting = false;
          if (attempt.active) {
            attempt.active = false;
            onOpenChangeRef.current(false);
          }
        })
        .catch(() => {
          attempt.starting = false;
          if (attempt.active) {
            attempt.active = false;
            onOpenChangeRef.current(false);
          }
        })
        .finally(() => {
          setIsStarting(false);
        });
      return () => {
        attempt.active = false;
        attempt.cancellation.abort();
      };
    }

    const attempt: PickerAttempt = {
      cancellation: new AbortController(),
      active: true, starting: false, startInvoked: false, sourceLoad: 0, hasLoadedSources: false, audioLoad: 0, nativeAudioLoad: 0,
      hasLoadedNativeAudio: false,
      webAttemptId: nativeCapture ? undefined : crypto.randomUUID(),
      scope: nativeCapture && nativeSessionId
        ? { sessionId: nativeSessionId, attemptId: crypto.randomUUID() } : undefined,
    };
    attemptRef.current = attempt;
    const loadCaptureConfig = async () => {
      setError(null);
      setIsStarting(false);
      setAudioMode("none");
      nativeAudioSelectionRef.current = { candidates: [], sourceId: "" };
      setNativeAudioSourceId("");
      setNativeAudioCandidates([]);
      setNativeAudioError(null);
      setIsLoadingNativeAudio(false);
      setHasLoadedNativeAudio(false);
      setScreenCapturePlatform(null);
      setNativePickerMode("unavailable");
      setNativeAudioSupported(false);
      setDisplaySources([]);
      setDisplaySourceId("");
      setDisplaySourcesError(null);
      setApplicationAudioStreams([]);
      setIsLoadingApplicationAudio(false);
      setIsLoadingCapturePlatform(true);
      setIsLoadingDisplaySources(false);
      try {
        if (nativeCapture) {
          if (!attempt.scope) throw new Error("The native voice session is unavailable.");
          const capabilities = await getNativeScreenShareCapabilities();
          if (!attempt.active) return;
          const mode = nativeScreenSharePickerMode(capabilities);
          setNativePickerMode(mode);
          if (mode === "unavailable") {
            throw new Error(capabilities.unavailable_reason ?? "Native screen capture or hardware encoding is unavailable on this device.");
          }
          const supportsAudio = mode === "system" || supportsNativeScreenAudio(capabilities.backend);
          setNativeAudioSupported(supportsAudio);
          if (mode === "system") {
            if (supportsAudio) {
              await loadNativeAudioCandidates(attempt);
            }
            return;
          }
          const platform = getNativeSelectedScreenCapturePlatform(attempt.scope);
          setScreenCapturePlatform(platform);
          await Promise.all([
            loadDisplaySources(platform, attempt),
            supportsAudio ? loadNativeAudioCandidates(attempt) : Promise.resolve(),
          ]);
          return;
        }
        const platform = await getScreenCapturePlatform(attempt.webAttemptId);
        if (!attempt.active) return;
        setScreenCapturePlatform(platform);
        await loadDisplaySources(platform, attempt);
        if (attempt.active) await loadApplicationAudioStreams(platform, attempt);
      } catch (caught) {
        if (attempt.active) {
          setError(caught instanceof Error ? caught.message : String(caught));
        }
      } finally {
        if (attempt.active) {
          setIsLoadingCapturePlatform(false);
          setIsLoadingDisplaySources(false);
        }
      }
    };
    void loadCaptureConfig();
    return () => {
      attempt.active = false;
      attempt.cancellation.abort();
      void releaseNativeScreenShareSources(attempt.scope ?? attempt.webAttemptId).catch(() => {});
    };
  }, [nativeCapture, nativeSessionId, open, trustedNativePickerWindow]);

  useEffect(() => {
    const attempt = attemptRef.current;
    if (!open || !screenCapturePlatform?.usesCustomSourcePicker || !attempt?.active || isStarting) return;
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && typeof document.hasFocus === "function" && !document.hasFocus()) {
        return;
      }
      void loadDisplaySources(screenCapturePlatform, attempt, true);
    }, 2_000);
    return () => clearInterval(timer);
  }, [open, screenCapturePlatform, loadDisplaySources, isStarting]);

  const inputDeviceOptions = useMemo(() => screenShareInputOptions(audioDevices.inputs, audioInputDeviceId), [audioDevices.inputs, audioInputDeviceId]);
  const applicationAudioOptions = useMemo(() => screenShareApplicationAudioOptions(applicationAudioStreams, applicationAudioStreamId), [applicationAudioStreamId, applicationAudioStreams]);

  const start = async () => {
    const attempt = attemptRef.current;
    if (!attempt?.active || attempt.starting || !canStart) return;
    attempt.starting = true;
    // Ignore a refresh already in flight, including one that completes after a
    // failed start. The native catalog also rejects commits after token consumption.
    ++attempt.sourceLoad;
    setIsStarting(true);
    setError(null);
    try {
      if (nativeCapture) {
        if (attempt.nativeAudioRequest) {
          await attempt.nativeAudioRequest;
          if (!attempt.active) return;
        }
        attempt.startInvoked = true;
        const source = displaySources.find((candidate) => candidate.id === displaySourceId);
        if (nativePickerMode === "selected" && !source?.nativeSourceReference) {
          throw new Error("Refresh sources and choose a screen or window to share.");
        }
        const latestAudio = nativeAudioSelectionRef.current;
        const selectedAudioCandidate = nativeAudioSupported
          ? latestAudio.candidates.find(
            (candidate) => candidate.id === latestAudio.sourceId && candidate.available,
          )
          : undefined;
        await onStart({
          audioMode: selectedAudioCandidate ? "application" : "none",
          applicationAudioStreamId: selectedAudioCandidate?.id,
          nativeSourceReference: source?.nativeSourceReference ?? undefined,
          displaySourceFramerate: source?.displayFrequency ?? null,
        }, attempt.cancellation.signal);
        attempt.starting = false;
        attempt.startInvoked = false;
        if (attempt.active) onOpenChange(false);
        return;
      }
      if (screenCapturePlatform?.usesCustomSourcePicker && !displaySourceId) {
        throw new Error("Choose a screen or window to share.");
      }
      if (audioMode === "application" && !applicationAudioStreamId) {
        throw new Error("Choose an application audio stream.");
      }
      let selectedDisplaySource = displaySources.find(
        (source) => source.id === displaySourceId,
      );
      if (!screenCapturePlatform?.usesCustomSourcePicker) {
        [selectedDisplaySource] =
          (await screenCapturePlatform?.listSources()) ?? [];
      }
      attempt.cancellation.signal.throwIfAborted();
      await onStart({
        ...(attempt.webAttemptId && { pickerAttemptId: attempt.webAttemptId }),
        audioMode,
        displaySourceId: screenCapturePlatform?.usesCustomSourcePicker
          ? displaySourceId
          : undefined,
        displaySourceAppBundleId:
          screenCapturePlatform?.usesCustomSourcePicker
            ? selectedDisplaySource?.appBundleId ?? null
            : undefined,
        displaySourceFramerate:
          selectedDisplaySource?.displayFrequency ?? null,
        audioInputDeviceId:
          audioMode === "input" ? audioInputDeviceId : undefined,
        applicationAudioStreamId:
          audioMode === "application" ? applicationAudioStreamId : undefined,
      }, attempt.cancellation.signal);
      attempt.starting = false;
      if (attempt.active) onOpenChange(false);
    } catch (caught) {
      if (attempt.active) {
        if (nativeCapture && isScreenSelectionCancelled(caught)) {
          attempt.starting = false;
          attempt.startInvoked = false;
          attempt.active = false;
          onOpenChange(false);
          return;
        }
        setError(caught instanceof Error ? caught.message : String(caught));
        // Native source authority is consumed by an attempt, even if initialization fails.
        if (nativeCapture && nativePickerMode === "selected") {
          await attempt.sourceRequest;
          attempt.starting = false;
          attempt.startInvoked = false;
          await loadDisplaySources(screenCapturePlatform, attempt);
        } else if (nativeCapture && nativeAudioSupported && nativeAudioSelectionRef.current.sourceId) {
          // One-time audio token was consumed on the failed start; clear stale selection so a
          // retry either uses video-only or lets the user refresh audio candidates explicitly.
          setNativeAudioSourceId("");
        }
      }
    } finally {
      attempt.starting = false;
      attempt.startInvoked = false;
      if (attempt.active) setIsStarting(false);
    }
  };

  const handleOpenChange = (nextOpen: boolean) => {
    const attempt = attemptRef.current;
    if (!nextOpen && attempt?.starting && !nativeCapture) return;
    if (!nextOpen && attempt) {
      attempt.active = false;
      attempt.cancellation.abort();
      void releaseNativeScreenShareSources(attempt.scope ?? attempt.webAttemptId).catch(() => {});
    }
    if (nextOpen) {
      setAudioMode("none");
      setAudioInputDeviceId(SYSTEM_DEFAULT_AUDIO_DEVICE_ID);
      setApplicationAudioStreamId("");
      setNativeAudioSourceId("");
      setHasLoadedNativeAudio(false);
      setError(null);
      setApplicationAudioError(null);
      setNativeAudioError(null);
    }
    onOpenChange(nextOpen);
  };

  const nativeReady = (nativePickerMode === "system" && !isLoadingNativeAudio) ||
    (nativePickerMode === "selected" && !isLoadingDisplaySources && !isLoadingNativeAudio &&
      Boolean(displaySources.find((source) => source.id === displaySourceId)?.nativeSourceReference));
  const browserReady = !(
        !screenCapturePlatform ||
        (screenCapturePlatform?.usesCustomSourcePicker &&
          (isLoadingDisplaySources || !displaySourceId)) ||
        (audioMode === "application" &&
          (!applicationAudioStreamId ||
            isLoadingApplicationAudio ||
            applicationAudioOptions.length === 0))
      );
  const canStart = !isStarting && !isLoadingCapturePlatform && (nativeCapture ? nativeReady : browserReady);

  return {
    audioDevices,
    audioMode,
    setAudioMode,
    audioInputDeviceId,
    setAudioInputDeviceId,
    displaySources,
    displaySourceId,
    setDisplaySourceId,
    applicationAudioStreams,
    applicationAudioStreamId,
    setApplicationAudioStreamId,
    applicationAudioOptions,
    inputDeviceOptions,
    screenCapturePlatform,
    isLoadingCapturePlatform,
    isLoadingDisplaySources,
    isLoadingApplicationAudio,
    isStarting,
    error: error ?? displaySourcesError,
    applicationAudioError,
    nativeAudioCandidates,
    nativeAudioSourceId,
    setNativeAudioSourceId,
    isLoadingNativeAudio,
    hasLoadedNativeAudio,
    nativeAudioError,
    loadNativeAudioCandidates,
    loadDisplaySources,
    loadApplicationAudioStreams,
    start,
    handleOpenChange,
    canStart,
    nativeCapture,
    nativeSystemPicker: nativeCapture && nativePickerMode === "system",
    nativeAudioSupported: nativeCapture && nativeAudioSupported,
    usesTrustedNativePickerWindow: nativeCapture && trustedNativePickerWindow === true,
    trustedNativePickerVisible: nativeCapture && trustedNativePickerWindow === true && trustedNativePickerVisible,
    suppressDialog: nativeCapture && trustedNativePickerWindow !== false,
  };
}

export type ScreenShareDialogController = ReturnType<typeof useScreenShareDialogController>;
