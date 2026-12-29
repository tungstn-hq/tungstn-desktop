import { Monitor } from "lucide-react";
import {
  Suspense,
  startTransition,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import { modalSurfaceClassName } from "@/components/ui/modal-surface";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPanel } from "@/components/ui/status-panel";
import { cn } from "@/lib/utils";
import {
  applyPickerTheme,
  DEFAULT_PICKER_STRINGS,
  getPickerApi,
  type PickerAPI,
  type PickerFilter,
  type PickerStatePayload,
  type PickerStatusMessage,
  type PickerStrings,
  type PickerVideoCard,
} from "./picker-api";
import { PickerAudioDock } from "./picker-audio-dock";
import { PickerSourceCard } from "./picker-card";
import { PickerModalFooter, PickerModalHeader } from "./picker-modal-chrome";

const SCREEN_SKELETON_KEYS = ["sk-s1", "sk-s2"] as const;
const WINDOW_SKELETON_KEYS = ["sk-w1", "sk-w2", "sk-w3", "sk-w4"] as const;

function PickerGridSkeleton({ strings }: { strings: PickerStrings }) {
  return (
    <div data-slot="skeleton-grid" className="space-y-5">
      <section>
        <h2 className="mb-2.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          {strings.sectionScreens}
        </h2>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-3">
          {SCREEN_SKELETON_KEYS.map((key) => (
            <div
              key={key}
              className="flex flex-col gap-2 rounded-xl border border-border/60 bg-background/40 p-2"
            >
              <Skeleton className="aspect-video w-full rounded-lg" />
              <Skeleton className="h-3.5 w-2/3 rounded-sm" />
            </div>
          ))}
        </div>
      </section>
      <section>
        <h2 className="mb-2.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          {strings.sectionWindows}
        </h2>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-3">
          {WINDOW_SKELETON_KEYS.map((key) => (
            <div
              key={key}
              className="flex flex-col gap-2 rounded-xl border border-border/60 bg-background/40 p-2"
            >
              <Skeleton className="aspect-video w-full rounded-lg" />
              <Skeleton className="h-3.5 w-2/3 rounded-sm" />
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

function getAvailableAudioKey(state: PickerStatePayload | null, key: string | null): string | null {
  if (!state || !key || key === "none") return null;
  return state.audioOptions.some((opt) => opt.key === key && opt.available) ? key : null;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const selector = [
    "button:not([disabled])",
    "input:not([disabled])",
    '[tabindex]:not([tabindex="-1"])',
  ].join(",");
  return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
    (element) => !element.hasAttribute("hidden") && element.tabIndex >= 0,
  );
}

export interface WindowsScreenSharePickerAppProps {
  api?: PickerAPI | null;
}

export function WindowsScreenSharePickerApp({
  api: injectedApi,
}: WindowsScreenSharePickerAppProps) {
  const api = injectedApi !== undefined ? injectedApi : getPickerApi();

  const [strings, setStrings] = useState<PickerStrings>(DEFAULT_PICKER_STRINGS);
  const [state, setState] = useState<PickerStatePayload | null>(null);
  const [activeFilter, setActiveFilter] = useState<PickerFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedVideoKey, setSelectedVideoKey] = useState<string | null>(null);
  const [focusedCardKey, setFocusedCardKey] = useState<string | null>(null);
  const [selectedAudioKey, setSelectedAudioKey] = useState("none");
  const [audioIntent, setAudioIntent] = useState<"auto" | "muted" | "pinned">("auto");
  const [selectedWindowHadAudioOnSelect, setSelectedWindowHadAudioOnSelect] = useState(false);
  const [audioMenuOpen, setAudioMenuOpen] = useState(false);
  const [missingHelpOpen, setMissingHelpOpen] = useState(false);
  const [manualRefreshInFlight, setManualRefreshInFlight] = useState(false);
  const [localStatusMessage, setLocalStatusMessage] = useState<PickerStatusMessage | null>(null);
  const [belowFoldNewWindowKeys, setBelowFoldNewWindowKeys] = useState<string[]>([]);

  // Authoritative refs so event listeners & double-click confirm never read stale closures.
  const stateRef = useRef<PickerStatePayload | null>(null);
  const selectedVideoKeyRef = useRef<string | null>(null);
  const focusedCardKeyRef = useRef<string | null>(null);
  const selectedAudioKeyRef = useRef("none");
  const lastPinnedAudioKeyRef = useRef<string | null>(null);
  const audioIntentRef = useRef<"auto" | "muted" | "pinned">("auto");
  const preferAudioOnRef = useRef(false);
  const lastSuggestedAudioNonceRef = useRef(0);
  const audioMenuOpenRef = useRef(false);
  const searchQueryRef = useRef("");
  const manualRefreshInFlightRef = useRef(false);
  const pointerDownRef = useRef(false);
  const deferredStateRef = useRef<PickerStatePayload | null>(null);
  const graceUntilMsRef = useRef(Date.now() + 350);
  const lastKnownAudioLabelsRef = useRef(new Map<string, string>());
  const knownWindowKeysRef = useRef(new Set<string>());
  const hasRecordedInitialWindowsRef = useRef(false);
  const mouseDownInsideDialogRef = useRef(false);

  const modalRef = useRef<HTMLDivElement | null>(null);
  const gridViewportRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const audioContainerRef = useRef<HTMLDivElement | null>(null);
  const audioTriggerRef = useRef<HTMLButtonElement | null>(null);
  const cardRefs = useRef(new Map<string, HTMLButtonElement>());
  const windowsSectionVisibleRef = useRef(false);

  const updateAudioMenuOpen = useCallback((nextOpen: boolean, returnFocus = false) => {
    audioMenuOpenRef.current = nextOpen;
    setAudioMenuOpen(nextOpen);
    if (!nextOpen && returnFocus) {
      audioTriggerRef.current?.focus();
    }
  }, []);

  const applyIncomingState = useCallback((nextState: PickerStatePayload) => {
    const previousState = stateRef.current;
    stateRef.current = nextState;
    applyPickerTheme(nextState.theme);
    setState(nextState);

    graceUntilMsRef.current = nextState.graceRemainingMs > 0
      ? Date.now() + nextState.graceRemainingMs
      : 0;

    for (const opt of nextState.audioOptions) {
      lastKnownAudioLabelsRef.current.set(opt.key, opt.label);
    }

    let nextAudioKey = selectedAudioKeyRef.current;
    if (nextState.suggestedAudioNonce !== lastSuggestedAudioNonceRef.current) {
      lastSuggestedAudioNonceRef.current = nextState.suggestedAudioNonce;
      if (typeof nextState.suggestedAudioKey === "string") {
        nextAudioKey = nextState.suggestedAudioKey;
      }
    }

    let nextLocalStatus: PickerStatusMessage | null | undefined;
    const currentVideoKey = selectedVideoKeyRef.current;
    if (
      currentVideoKey
      && nextState.hasLoadedVideo
      && !nextState.videoCards.some((card) => card.key === currentVideoKey)
    ) {
      selectedVideoKeyRef.current = null;
      setSelectedVideoKey(null);
      if (!nextState.status && previousState && previousState.phase !== "starting") {
        nextLocalStatus = {
          variant: "warning",
          message: "The selected window closed or was minimized. Choose another source.",
        };
      }
    }

    if (!nextState.audioSupported) {
      nextAudioKey = "none";
    } else if (
      nextAudioKey !== "none"
      && nextState.hasLoadedAudio
      && !getAvailableAudioKey(nextState, nextAudioKey)
    ) {
      const vanishedLabel = lastKnownAudioLabelsRef.current.get(nextAudioKey)
        ?? "The selected audio source";
      nextAudioKey = "none";
      if (!nextState.status && previousState && previousState.phase !== "starting") {
        nextLocalStatus = {
          variant: "warning",
          message: `${vanishedLabel} is no longer available for audio. Audio switched to Video only.`,
        };
      }
    }

    if (nextAudioKey !== selectedAudioKeyRef.current) {
      selectedAudioKeyRef.current = nextAudioKey;
      setSelectedAudioKey(nextAudioKey);
    }

    if (nextState.phase === "starting" && audioMenuOpenRef.current) {
      updateAudioMenuOpen(false, false);
    }

    if (nextState.status) {
      setLocalStatusMessage(null);
    } else if (nextLocalStatus !== undefined) {
      setLocalStatusMessage(nextLocalStatus);
    }

    // Track newly discovered below-fold windows after initial load.
    const existingKeys = new Set(nextState.videoCards.map((card) => card.key));
    setBelowFoldNewWindowKeys((prev) => {
      const filtered = prev.filter((key) => existingKeys.has(key));
      return filtered.length === prev.length ? prev : filtered;
    });

    if (nextState.hasLoadedVideo) {
      const currentWindows = nextState.videoCards.filter((card) => card.kind === "window");
      if (!hasRecordedInitialWindowsRef.current) {
        hasRecordedInitialWindowsRef.current = true;
        for (const win of currentWindows) {
          knownWindowKeysRef.current.add(win.key);
        }
      } else {
        const newlyAdded: string[] = [];
        for (const win of currentWindows) {
          if (!knownWindowKeysRef.current.has(win.key)) {
            knownWindowKeysRef.current.add(win.key);
            newlyAdded.push(win.key);
          }
        }
        if (newlyAdded.length > 0 && typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => {
            const viewport = gridViewportRef.current;
            if (!viewport || !windowsSectionVisibleRef.current) return;
            const viewportBottom = viewport.scrollTop + viewport.clientHeight;
            const hiddenBelow = newlyAdded.filter((key) => {
              const node = cardRefs.current.get(key);
              return Boolean(node && node.offsetTop > viewportBottom - 16);
            });
            if (hiddenBelow.length > 0) {
              setBelowFoldNewWindowKeys((prev) => Array.from(new Set([...prev, ...hiddenBelow])));
            }
          });
        }
      }
    }
  }, [updateAudioMenuOpen]);

  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    const unsubscribe = api.onState((nextState) => {
      if (cancelled) return;
      if (pointerDownRef.current && stateRef.current?.hasLoadedVideo) {
        deferredStateRef.current = nextState;
        return;
      }
      if (stateRef.current) {
        startTransition(() => {
          applyIncomingState(nextState);
        });
      } else {
        applyIncomingState(nextState);
      }
    });

    void api.ready().then((initPayload) => {
      if (cancelled) return;
      if (initPayload?.strings && typeof initPayload.strings === "object") {
        setStrings((prev) => ({ ...prev, ...initPayload.strings }));
      }
      if (initPayload?.state) {
        applyIncomingState(initPayload.state);
      }
    }).catch(() => {});

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [api, applyIncomingState]);

  useEffect(() => {
    applyPickerTheme(state?.theme);
  }, [state?.theme]);

  useEffect(() => {
    const nextTitle = state?.mode === "switch" ? strings.titleSwitch : strings.titleStart;
    document.title = nextTitle;
  }, [state?.mode, strings.titleStart, strings.titleSwitch]);

  // Pointer-hold buffering so background refreshes never shift cards mid-click.
  useEffect(() => {
    const handlePointerDown = (event: Event) => {
      pointerDownRef.current = true;
      const target = event.target as Node | null;
      if (
        audioMenuOpenRef.current
        && target
        && !audioContainerRef.current?.contains(target)
      ) {
        updateAudioMenuOpen(false, false);
      }
    };

    const releasePointerHold = () => {
      if (!pointerDownRef.current) return;
      pointerDownRef.current = false;
      if (deferredStateRef.current) {
        const next = deferredStateRef.current;
        deferredStateRef.current = null;
        applyIncomingState(next);
      }
    };

    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("pointerup", releasePointerHold);
    window.addEventListener("pointercancel", releasePointerHold);
    window.addEventListener("blur", releasePointerHold);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("pointerup", releasePointerHold);
      window.removeEventListener("pointercancel", releasePointerHold);
      window.removeEventListener("blur", releasePointerHold);
    };
  }, [applyIncomingState, updateAudioMenuOpen]);

  const selectVideoCard = useCallback((key: string) => {
    const currentState = stateRef.current;
    if (!currentState || currentState.phase === "starting") return;
    const card = currentState.videoCards.find((item) => item.key === key);
    if (!card) return;

    const changed = selectedVideoKeyRef.current !== key;
    selectedVideoKeyRef.current = key;
    focusedCardKeyRef.current = key;
    setSelectedVideoKey(key);
    setFocusedCardKey(key);

    if (changed) {
      setLocalStatusMessage(null);
      if (!currentState.audioSupported) {
        selectedAudioKeyRef.current = "none";
        setSelectedAudioKey("none");
        setSelectedWindowHadAudioOnSelect(false);
      } else if (audioIntentRef.current === "auto") {
        const matched = card.kind === "window"
          ? getAvailableAudioKey(currentState, card.matchedAudioKey)
          : null;
        if (matched) {
          selectedAudioKeyRef.current = matched;
          setSelectedAudioKey(matched);
          setSelectedWindowHadAudioOnSelect(true);
        } else if (card.kind === "screen" && preferAudioOnRef.current) {
          const systemKey = getAvailableAudioKey(currentState, "system") ?? "none";
          selectedAudioKeyRef.current = systemKey;
          setSelectedAudioKey(systemKey);
          setSelectedWindowHadAudioOnSelect(false);
        } else {
          selectedAudioKeyRef.current = "none";
          setSelectedAudioKey("none");
          setSelectedWindowHadAudioOnSelect(false);
        }
      }
    }
  }, []);

  const selectAudioKey = useCallback((key: string) => {
    const currentState = stateRef.current;
    if (!currentState || !currentState.audioSupported) {
      selectedAudioKeyRef.current = "none";
      setSelectedAudioKey("none");
      return;
    }
    if (key === "none") {
      audioIntentRef.current = "muted";
      setAudioIntent("muted");
      preferAudioOnRef.current = false;
      lastPinnedAudioKeyRef.current = null;
      selectedAudioKeyRef.current = "none";
      setSelectedAudioKey("none");
      return;
    }

    const selectedCard = currentState.videoCards.find(
      (item) => item.key === selectedVideoKeyRef.current,
    ) ?? null;
    const isMatchedForSelectedWindow =
      selectedCard?.kind === "window" && selectedCard.matchedAudioKey === key;

    if (isMatchedForSelectedWindow) {
      audioIntentRef.current = "auto";
      setAudioIntent("auto");
      preferAudioOnRef.current = true;
      lastPinnedAudioKeyRef.current = null;
      setSelectedWindowHadAudioOnSelect(true);
    } else {
      audioIntentRef.current = "pinned";
      setAudioIntent("pinned");
      preferAudioOnRef.current = true;
      lastPinnedAudioKeyRef.current = key;
    }
    selectedAudioKeyRef.current = key;
    setSelectedAudioKey(key);
  }, []);

  const toggleAudioMute = useCallback(() => {
    const currentState = stateRef.current;
    if (!currentState || !currentState.audioSupported || currentState.phase === "starting") return;

    const currentAudioKey = selectedAudioKeyRef.current;
    if (currentAudioKey !== "none") {
      if (audioIntentRef.current === "pinned") {
        lastPinnedAudioKeyRef.current = currentAudioKey;
      } else {
        lastPinnedAudioKeyRef.current = null;
      }
      audioIntentRef.current = "muted";
      setAudioIntent("muted");
      preferAudioOnRef.current = false;
      selectedAudioKeyRef.current = "none";
      setSelectedAudioKey("none");
      return;
    }

    const pinnedCandidate = getAvailableAudioKey(currentState, lastPinnedAudioKeyRef.current);
    if (pinnedCandidate) {
      audioIntentRef.current = "pinned";
      setAudioIntent("pinned");
      preferAudioOnRef.current = true;
      selectedAudioKeyRef.current = pinnedCandidate;
      setSelectedAudioKey(pinnedCandidate);
      return;
    }

    audioIntentRef.current = "auto";
    setAudioIntent("auto");
    preferAudioOnRef.current = true;

    const selectedCard = currentState.videoCards.find(
      (item) => item.key === selectedVideoKeyRef.current,
    ) ?? null;
    let candidateKey: string | null = selectedCard?.kind === "window"
      ? getAvailableAudioKey(currentState, selectedCard.matchedAudioKey)
      : null;
    if (!candidateKey) {
      candidateKey = getAvailableAudioKey(currentState, "system");
    }
    if (!candidateKey) {
      candidateKey = currentState.audioOptions.find((opt) => opt.available)?.key ?? null;
    }
    if (candidateKey) {
      selectedAudioKeyRef.current = candidateKey;
      setSelectedAudioKey(candidateKey);
      if (selectedCard?.kind === "window" && selectedCard.matchedAudioKey === candidateKey) {
        setSelectedWindowHadAudioOnSelect(true);
      }
    }
  }, []);

  const triggerManualRefresh = useCallback(async () => {
    const currentState = stateRef.current;
    if (!api || !currentState || currentState.phase === "starting" || manualRefreshInFlightRef.current) {
      return;
    }
    manualRefreshInFlightRef.current = true;
    setManualRefreshInFlight(true);
    try {
      await api.refresh();
    } catch {
      // Errors are surfaced via main-process state pushes.
    } finally {
      manualRefreshInFlightRef.current = false;
      setManualRefreshInFlight(false);
    }
  }, [api]);

  const submitConfirm = useCallback(async () => {
    const currentState = stateRef.current;
    const videoKey = selectedVideoKeyRef.current;
    if (
      !api
      || !currentState
      || currentState.phase !== "ready"
      || !videoKey
      || currentState.capabilitiesUnavailableReason
    ) {
      return;
    }
    updateAudioMenuOpen(false, false);
    try {
      await api.confirm({
        videoKey,
        audioKey: currentState.audioSupported ? selectedAudioKeyRef.current : "none",
      });
    } catch {
      // Expected rejections during grace period or recovery are reflected in state.
    }
  }, [api, updateAudioMenuOpen]);

  const handleDoubleClickCard = useCallback((key: string) => {
    const currentState = stateRef.current;
    if (!currentState || currentState.phase === "starting" || Date.now() < graceUntilMsRef.current) {
      return;
    }
    selectVideoCard(key);
    void submitConfirm();
  }, [selectVideoCard, submitConfirm]);

  const handleOpenAudioMenu = useCallback(() => {
    const currentState = stateRef.current;
    if (!currentState || !currentState.audioSupported || currentState.phase === "starting") return;
    updateAudioMenuOpen(true, false);
    if (api) {
      void api.refreshAudio().catch(() => {});
    }
  }, [api, updateAudioMenuOpen]);

  const handleCloseAudioMenu = useCallback((returnFocus: boolean) => {
    updateAudioMenuOpen(false, returnFocus);
  }, [updateAudioMenuOpen]);

  const handleCancel = useCallback(() => {
    if (!api) return;
    void api.cancel();
  }, [api]);

  const handleStopSharing = useCallback(() => {
    if (!api) return;
    updateAudioMenuOpen(false, false);
    void api.stopSharing();
  }, [api, updateAudioMenuOpen]);

  const handleSelectFilter = useCallback((nextFilter: PickerFilter) => {
    startTransition(() => {
      setActiveFilter(nextFilter);
    });
  }, []);

  const handleSearchChange = useCallback((nextValue: string) => {
    searchQueryRef.current = nextValue;
    setSearchQuery(nextValue);
  }, []);

  const deferredSearchQuery = useDeferredValue(searchQuery);

  const allScreens = useMemo(
    () => (state ? state.videoCards.filter((card) => card.kind === "screen") : []),
    [state],
  );
  const allWindows = useMemo(
    () => (state ? state.videoCards.filter((card) => card.kind === "window") : []),
    [state],
  );

  const trimmedQuery = deferredSearchQuery.trim().toLowerCase();

  const filteredScreens = useMemo(() => {
    if (activeFilter === "windows") return [];
    if (!trimmedQuery) return allScreens;
    return allScreens.filter(
      (card) =>
        card.title.toLowerCase().includes(trimmedQuery)
        || Boolean(card.subtitle && card.subtitle.toLowerCase().includes(trimmedQuery)),
    );
  }, [activeFilter, allScreens, trimmedQuery]);

  const filteredWindows = useMemo(() => {
    if (activeFilter === "screens") return [];
    if (!trimmedQuery) return allWindows;
    return allWindows.filter((card) => card.title.toLowerCase().includes(trimmedQuery));
  }, [activeFilter, allWindows, trimmedQuery]);

  const isInitialSkeleton = !state || (state.phase === "loading" && !state.hasLoadedVideo);
  const showScreensSection = !isInitialSkeleton && filteredScreens.length > 0;
  const showWindowsSection = !isInitialSkeleton
    && activeFilter !== "screens"
    && (filteredWindows.length > 0 || (activeFilter === "windows" && !trimmedQuery));
  windowsSectionVisibleRef.current = showWindowsSection;

  const visibleCards = useMemo<PickerVideoCard[]>(() => {
    const combined: PickerVideoCard[] = [];
    if (showScreensSection) combined.push(...filteredScreens);
    if (showWindowsSection) combined.push(...filteredWindows);
    return combined;
  }, [filteredScreens, filteredWindows, showScreensSection, showWindowsSection]);

  const visibleCardsRef = useRef<PickerVideoCard[]>(visibleCards);
  visibleCardsRef.current = visibleCards;

  const rovingFocusKey = useMemo(() => {
    if (visibleCards.length === 0) return null;
    if (focusedCardKey && visibleCards.some((card) => card.key === focusedCardKey)) {
      return focusedCardKey;
    }
    if (selectedVideoKey && visibleCards.some((card) => card.key === selectedVideoKey)) {
      return selectedVideoKey;
    }
    return visibleCards[0]?.key ?? null;
  }, [focusedCardKey, selectedVideoKey, visibleCards]);

  const moveGridFocus = useCallback((direction: "left" | "right" | "up" | "down") => {
    const cards = visibleCardsRef.current;
    const visibleEls = cards
      .map((card) => cardRefs.current.get(card.key))
      .filter((node): node is HTMLButtonElement => Boolean(node));
    if (visibleEls.length === 0) return;

    const activeEl = document.activeElement;
    let index = visibleEls.findIndex((el) => el === activeEl);
    if (index === -1) {
      index = visibleEls.findIndex(
        (el) => el.getAttribute("data-card-key") === focusedCardKeyRef.current,
      );
    }
    if (index === -1) {
      visibleEls[0]?.focus();
      return;
    }

    if (direction === "left") {
      visibleEls[Math.max(0, index - 1)]?.focus();
      return;
    }
    if (direction === "right") {
      visibleEls[Math.min(visibleEls.length - 1, index + 1)]?.focus();
      return;
    }

    const currentEl = visibleEls[index];
    if (!currentEl) return;
    const currentRect = currentEl.getBoundingClientRect();
    const currentCenterX = currentRect.left + currentRect.width / 2;
    const goingDown = direction === "down";
    let bestEl: HTMLButtonElement | null = null;
    let bestRowDelta = Number.POSITIVE_INFINITY;
    let bestXDelta = Number.POSITIVE_INFINITY;

    for (const candidate of visibleEls) {
      if (candidate === currentEl) continue;
      const rect = candidate.getBoundingClientRect();
      const rowDelta = goingDown ? rect.top - currentRect.top : currentRect.top - rect.top;
      if (rowDelta <= 10) continue;
      const xDelta = Math.abs(rect.left + rect.width / 2 - currentCenterX);
      if (
        rowDelta < bestRowDelta - 16
        || (Math.abs(rowDelta - bestRowDelta) <= 16 && xDelta < bestXDelta)
      ) {
        bestRowDelta = rowDelta;
        bestXDelta = xDelta;
        bestEl = candidate;
      }
    }
    bestEl?.focus();
  }, []);

  // Global keyboard shortcuts, layered Escape, roving card navigation, and Tab focus trap.
  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Tab" && modalRef.current) {
        const focusables = getFocusableElements(modalRef.current);
        if (focusables.length > 0) {
          const first = focusables[0]!;
          const last = focusables[focusables.length - 1]!;
          const active = document.activeElement as HTMLElement | null;
          if (event.shiftKey) {
            if (!active || active === first || !modalRef.current.contains(active)) {
              event.preventDefault();
              last.focus();
            }
          } else if (!active || active === last || !modalRef.current.contains(active)) {
            event.preventDefault();
            first.focus();
          }
        }
        return;
      }

      const inSearch = document.activeElement === searchInputRef.current;

      if (event.key === "Escape") {
        event.preventDefault();
        if (audioMenuOpenRef.current) {
          updateAudioMenuOpen(false, true);
          return;
        }
        if (searchQueryRef.current.length > 0) {
          handleSearchChange("");
          return;
        }
        handleCancel();
        return;
      }

      if (event.key === "F5" || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "r")) {
        event.preventDefault();
        void triggerManualRefresh();
        return;
      }

      if (
        (event.key === "/" && !inSearch && !event.ctrlKey && !event.metaKey && !event.altKey)
        || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f")
      ) {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }

      if (audioMenuOpenRef.current) return;

      if (!inSearch && !event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === "m") {
        event.preventDefault();
        toggleAudioMute();
        return;
      }

      if (inSearch) return;

      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl?.closest('[role="tablist"]')) return;

      const focusedCardEl = activeEl?.closest<HTMLElement>("[data-card-key]") ?? null;

      if (event.key === "ArrowLeft") {
        event.preventDefault();
        moveGridFocus("left");
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        moveGridFocus("right");
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        moveGridFocus("up");
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        moveGridFocus("down");
      } else if (event.key === " " && focusedCardEl) {
        event.preventDefault();
        const key = focusedCardEl.getAttribute("data-card-key");
        if (key) selectVideoCard(key);
      } else if (event.key === "Enter" && focusedCardEl) {
        event.preventDefault();
        const key = focusedCardEl.getAttribute("data-card-key");
        if (key && selectedVideoKeyRef.current === key) {
          void submitConfirm();
        } else if (key) {
          selectVideoCard(key);
        }
      } else if (
        event.key === "Enter"
        && selectedVideoKeyRef.current
        && !(activeEl instanceof HTMLButtonElement)
      ) {
        event.preventDefault();
        void submitConfirm();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [
    handleCancel,
    handleSearchChange,
    moveGridFocus,
    selectVideoCard,
    submitConfirm,
    toggleAudioMute,
    triggerManualRefresh,
    updateAudioMenuOpen,
  ]);

  const handleCardFocus = useCallback((key: string) => {
    focusedCardKeyRef.current = key;
    setFocusedCardKey(key);
  }, []);

  const handleViewportScroll = useCallback(() => {
    const viewport = gridViewportRef.current;
    if (!viewport) return;
    setBelowFoldNewWindowKeys((prev) => {
      if (prev.length === 0) return prev;
      const viewportBottom = viewport.scrollTop + viewport.clientHeight;
      const remaining = prev.filter((key) => {
        const node = cardRefs.current.get(key);
        return Boolean(node && node.offsetTop > viewportBottom - 16);
      });
      return remaining.length === prev.length ? prev : remaining;
    });
  }, []);

  const handleJumpToNewWindows = useCallback(() => {
    const firstKey = belowFoldNewWindowKeys[0];
    setBelowFoldNewWindowKeys([]);
    if (firstKey) {
      const node = cardRefs.current.get(firstKey);
      if (node && typeof node.scrollIntoView === "function") {
        node.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    }
  }, [belowFoldNewWindowKeys]);

  const handleViewScreens = useCallback(() => {
    setActiveFilter("screens");
    const firstScreen = allScreens[0];
    if (firstScreen) {
      focusedCardKeyRef.current = firstScreen.key;
      setFocusedCardKey(firstScreen.key);
      requestAnimationFrame(() => {
        cardRefs.current.get(firstScreen.key)?.focus();
      });
    }
  }, [allScreens]);

  const isSwitch = state?.mode === "switch";
  const isStarting = state?.phase === "starting";
  const selectedCard = useMemo(
    () => (state && selectedVideoKey
      ? state.videoCards.find((card) => card.key === selectedVideoKey) ?? null
      : null),
    [selectedVideoKey, state],
  );
  const activeStatus = state?.status ?? localStatusMessage;
  const canConfirm = Boolean(
    selectedCard
    && !isStarting
    && state?.phase === "ready"
    && !state.capabilitiesUnavailableReason,
  );

  let primaryActionLabel = strings.shareAction;
  if (isStarting) {
    primaryActionLabel = strings.starting;
  } else if (isSwitch) {
    primaryActionLabel = strings.switchAction;
  }

  const titleText = isSwitch ? strings.titleSwitch : strings.titleStart;
  const emptyMessage = trimmedQuery ? strings.emptySearch : strings.emptySources;
  const showEmptyState = !isInitialSkeleton && filteredScreens.length === 0 && filteredWindows.length === 0;
  const showNewWindowsPill = showWindowsSection && belowFoldNewWindowKeys.length > 0;
  const hasLoadedPreviews = state?.hasLoadedPreviews ?? true;
  const newWindowsLabel = belowFoldNewWindowKeys.length === 1
    ? strings.newWindowsSingle
    : strings.newWindowsMany.replace("{{count}}", String(belowFoldNewWindowKeys.length));

  if (!state) {
    return null;
  }

  return (
    <div
      data-slot="picker-backdrop"
      className="fixed inset-0 flex items-center justify-center bg-black/35 p-4 select-none animate-in fade-in-0 duration-200 motion-reduce:animate-none"
      onMouseDown={(event) => {
        mouseDownInsideDialogRef.current = event.target !== event.currentTarget;
      }}
      onClick={(event) => {
        if (mouseDownInsideDialogRef.current) {
          mouseDownInsideDialogRef.current = false;
          return;
        }
        if (event.target === event.currentTarget) {
          handleCancel();
        }
      }}
    >
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="picker-title"
        className={cn(
          modalSurfaceClassName,
          "flex h-[min(37.5rem,calc(100dvh-2rem))] w-[min(48.75rem,calc(100vw-2rem))] flex-col overflow-hidden animate-in fade-in-0 zoom-in-95 duration-200 motion-reduce:animate-none",
        )}
      >
        <PickerModalHeader
          titleText={titleText}
          activeFilter={activeFilter}
          screenCount={allScreens.length}
          windowCount={allWindows.length}
          searchQuery={searchQuery}
          isStarting={isStarting}
          manualRefreshInFlight={manualRefreshInFlight}
          strings={strings}
          searchInputRef={searchInputRef}
          onSelectFilter={handleSelectFilter}
          onSearchChange={handleSearchChange}
          onManualRefresh={() => void triggerManualRefresh()}
          onCancel={handleCancel}
        />

        <div
          ref={gridViewportRef}
          data-scroll-container=""
          className="relative min-h-0 flex-1 overflow-y-auto px-6 py-4"
          onScroll={handleViewportScroll}
        >
          <Suspense fallback={<PickerGridSkeleton strings={strings} />}>
            {isInitialSkeleton && <PickerGridSkeleton strings={strings} />}

            {showScreensSection && (
              <section data-slot="screens-section" className="mb-5">
                <h2 className="mb-2.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {strings.sectionScreens}
                </h2>
                <div
                  role="listbox"
                  aria-label={strings.sectionScreens}
                  className="grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-3"
                >
                  {filteredScreens.map((card) => (
                    <PickerSourceCard
                      key={card.key}
                      card={card}
                      selected={selectedVideoKey === card.key}
                      tabIndex={rovingFocusKey === card.key ? 0 : -1}
                      disabled={isStarting}
                      hasLoadedPreviews={hasLoadedPreviews}
                      strings={strings}
                      cardRef={(node) => {
                        if (node) {
                          cardRefs.current.set(card.key, node);
                        } else {
                          cardRefs.current.delete(card.key);
                        }
                      }}
                      onSelect={selectVideoCard}
                      onDoubleClick={handleDoubleClickCard}
                      onFocus={handleCardFocus}
                    />
                  ))}
                </div>
              </section>
            )}

            {showWindowsSection && (
              <section data-slot="windows-section">
                <div className="mb-2.5 flex items-center justify-between gap-2">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {strings.sectionWindows}
                  </h2>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-slot="missing-window-btn"
                    aria-expanded={missingHelpOpen}
                    className="text-muted-foreground hover:text-foreground"
                    onClick={() => setMissingHelpOpen((prev) => !prev)}
                  >
                    {strings.missingWindow}
                  </Button>
                </div>

                {missingHelpOpen && (
                  <StatusPanel
                    variant="info"
                    size="compact"
                    data-slot="missing-window-panel"
                    className="mb-3"
                  >
                    {strings.missingWindowHelp}
                  </StatusPanel>
                )}

                {filteredWindows.length > 0 && (
                  <div
                    role="listbox"
                    aria-label={strings.sectionWindows}
                    className="grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-3"
                  >
                    {filteredWindows.map((card) => (
                      <PickerSourceCard
                        key={card.key}
                        card={card}
                        selected={selectedVideoKey === card.key}
                        tabIndex={rovingFocusKey === card.key ? 0 : -1}
                        disabled={isStarting}
                        hasLoadedPreviews={hasLoadedPreviews}
                        strings={strings}
                        cardRef={(node) => {
                          if (node) {
                            cardRefs.current.set(card.key, node);
                          } else {
                            cardRefs.current.delete(card.key);
                          }
                        }}
                        onSelect={selectVideoCard}
                        onDoubleClick={handleDoubleClickCard}
                        onFocus={handleCardFocus}
                      />
                    ))}
                  </div>
                )}
              </section>
            )}

            {showEmptyState && (
              <div
                data-slot="empty-state"
                className="flex h-full min-h-48 flex-col items-center justify-center gap-2 text-center text-sm text-muted-foreground"
              >
                <Monitor aria-hidden="true" className="h-8 w-8 text-muted-foreground/50" />
                <p>{emptyMessage}</p>
              </div>
            )}

            {showNewWindowsPill && (
              <div className="pointer-events-none sticky bottom-2 mt-3 flex justify-center">
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  data-slot="new-windows-pill"
                  className="pointer-events-auto rounded-full border border-border px-3 shadow-md"
                  onClick={handleJumpToNewWindows}
                >
                  {newWindowsLabel}
                </Button>
              </div>
            )}
          </Suspense>
        </div>

        {activeStatus && activeStatus.message && (
          <div data-slot="status-slot" className="px-6 pb-3 pt-2">
            <StatusPanel
              variant={activeStatus.variant}
              size="compact"
              action={
                activeStatus.action === "view-screens" ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-slot="status-action-btn"
                    className="bg-card/80 shadow-none"
                    onClick={handleViewScreens}
                  >
                    {strings.viewScreensAction}
                  </Button>
                ) : undefined
              }
            >
              {activeStatus.message}
            </StatusPanel>
          </div>
        )}

        <PickerAudioDock
          state={state}
          selectedCard={selectedCard}
          selectedAudioKey={selectedAudioKey}
          audioTouchedByUser={audioIntent !== "auto"}
          selectedWindowHadAudioOnSelect={selectedWindowHadAudioOnSelect}
          menuOpen={audioMenuOpen}
          strings={strings}
          containerRef={audioContainerRef}
          triggerRef={audioTriggerRef}
          onToggleMute={toggleAudioMute}
          onOpenMenu={handleOpenAudioMenu}
          onCloseMenu={handleCloseAudioMenu}
          onSelectAudio={selectAudioKey}
        />

        <PickerModalFooter
          qualitySummary={state?.qualitySummary ?? null}
          isSwitch={isSwitch}
          isStarting={isStarting}
          canConfirm={canConfirm}
          primaryActionLabel={primaryActionLabel}
          strings={strings}
          onStopSharing={handleStopSharing}
          onCancel={handleCancel}
          onConfirm={() => void submitConfirm()}
        />
      </div>
    </div>
  );
}
