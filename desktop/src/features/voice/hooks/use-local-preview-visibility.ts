import { useEffect, useRef, useState, type RefObject } from "react";
import { useWindowActive } from "@/hooks/use-window-active";
import {
  useWindowVisibility,
  useWorkspaceHiddenBehindSettings,
} from "@/hooks/use-window-visibility";

export const PAUSE_GRACE_MS = 750;

export type LocalPreviewPauseReason =
  | "manual"
  | "window-hidden"
  | "document-hidden"
  | "settings-overlay"
  | "offscreen"
  | "unfocused"
  | null;

export interface UseLocalPreviewVisibilityOptions {
  /** When false (e.g., remote video track), visibility gating is disabled. */
  enabled?: boolean;
  /** User explicitly paused the local preview. Triggers 0 ms immediate pause. */
  manuallyPaused?: boolean;
  /** Mirrors `voip.pause_local_preview_when_unfocused`. When false, unfocused visible windows stay live. */
  pauseWhenUnfocused?: boolean;
  /** Optional ref to the rendered preview element for IntersectionObserver offscreen gating. */
  targetRef?: RefObject<Element | null>;
  /** Optional override for tests; defaults to live shell Settings overlay visibility. */
  workspaceHiddenBehindSettings?: boolean;
}

export interface LocalPreviewVisibilityState {
  paused: boolean;
  reason: LocalPreviewPauseReason;
  showSuspendedPlaceholder: boolean;
  windowVisible: boolean;
  documentVisible: boolean;
  elementVisible: boolean;
  workspaceHiddenBehindSettings: boolean;
}

function resolveImmediatePauseReason(
  enabled: boolean,
  manuallyPaused: boolean,
  windowVisible: boolean,
): LocalPreviewPauseReason {
  if (!enabled) return null;
  if (manuallyPaused) return "manual";
  if (!windowVisible) return "window-hidden";
  return null;
}

function resolveDebouncedPauseReason(params: {
  enabled: boolean;
  documentVisible: boolean;
  workspaceHiddenBehindSettings: boolean;
  elementVisible: boolean;
  pauseWhenUnfocused: boolean;
  windowActive: boolean;
}): LocalPreviewPauseReason {
  if (!params.enabled) return null;
  if (!params.documentVisible) return "document-hidden";
  if (params.workspaceHiddenBehindSettings) return "settings-overlay";
  if (!params.elementVisible) return "offscreen";
  if (params.pauseWhenUnfocused && !params.windowActive) return "unfocused";
  return null;
}

function resolveEffectivePauseReason(
  enabled: boolean,
  immediateReason: LocalPreviewPauseReason,
  shouldDebounce: boolean,
  debouncedActive: boolean,
  debouncedCandidateReason: LocalPreviewPauseReason,
): LocalPreviewPauseReason {
  if (!enabled) return null;
  if (immediateReason !== null) return immediateReason;
  if (shouldDebounce && debouncedActive) return debouncedCandidateReason;
  return null;
}

export function useLocalPreviewVisibility(
  options: UseLocalPreviewVisibilityOptions = {},
): LocalPreviewVisibilityState {
  const {
    enabled = true,
    manuallyPaused = false,
    pauseWhenUnfocused = false,
    targetRef,
    workspaceHiddenBehindSettings: workspaceHiddenOverride,
  } = options;

  const { windowVisible, documentVisible } = useWindowVisibility();
  const windowActive = useWindowActive();
  const shellWorkspaceHidden = useWorkspaceHiddenBehindSettings();
  const workspaceHiddenBehindSettings =
    workspaceHiddenOverride ?? shellWorkspaceHidden;
  const [elementVisible, setElementVisible] = useState(true);
  const [debouncedActive, setDebouncedActive] = useState(false);

  const observerRef = useRef<IntersectionObserver | null>(null);
  const observedElementRef = useRef<Element | null>(null);

  useEffect(() => {
    const element = enabled && typeof IntersectionObserver !== "undefined"
      ? (targetRef?.current ?? null)
      : null;
    if (observedElementRef.current === element) return;
    observerRef.current?.disconnect();
    observerRef.current = null;
    observedElementRef.current = element;
    if (!element) {
      setElementVisible(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const rootBounds = entry.rootBounds;
      if (rootBounds && (rootBounds.width === 0 || rootBounds.height === 0)) {
        // Synthetic DOM environments (such as happy-dom) report 0x0 rootBounds;
        // remain optimistically visible rather than spuriously pausing.
        setElementVisible(true);
        return;
      }
      setElementVisible(entry.isIntersecting);
    });
    observer.observe(element);
    observerRef.current = observer;
  });

  useEffect(() => {
    return () => {
      observerRef.current?.disconnect();
      observerRef.current = null;
      observedElementRef.current = null;
    };
  }, []);

  const immediateReason = resolveImmediatePauseReason(
    enabled,
    manuallyPaused,
    windowVisible,
  );
  const debouncedCandidateReason = resolveDebouncedPauseReason({
    enabled,
    documentVisible,
    workspaceHiddenBehindSettings,
    elementVisible,
    pauseWhenUnfocused,
    windowActive,
  });

  const shouldDebounce = enabled
    && immediateReason === null
    && debouncedCandidateReason !== null;

  useEffect(() => {
    if (!shouldDebounce) {
      setDebouncedActive(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedActive(true);
    }, PAUSE_GRACE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [shouldDebounce]);

  const reason = resolveEffectivePauseReason(
    enabled,
    immediateReason,
    shouldDebounce,
    debouncedActive,
    debouncedCandidateReason,
  );
  const paused = reason !== null;
  const showSuspendedPlaceholder =
    reason === "manual"
    || reason === "unfocused"
    || reason === "settings-overlay";

  return {
    paused,
    reason,
    showSuspendedPlaceholder,
    windowVisible,
    documentVisible,
    elementVisible,
    workspaceHiddenBehindSettings,
  };
}
