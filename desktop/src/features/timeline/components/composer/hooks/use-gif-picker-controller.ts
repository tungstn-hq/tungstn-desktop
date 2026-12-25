import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { GifSearchAuthMode } from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { useTrustedRemoteGifOriginsStore } from "../../../state/trusted-remote-gif-origins-store";
import type { GifSearchResult } from "../gif-picker";
import { isKlipyGifSearchBaseUrl } from "../gif-picker-auth";
import {
  extractHttpsSearchEndpointOrigin,
  summarizeUntrustedPickerOrigins,
  type PickerPreviewOriginPolicy,
  type UntrustedPickerOriginSummary,
} from "../gif-picker-origin-policy";
import { resolveMasonryScroller, resetMasonryScroll } from "../gif-picker-scroll";
import {
  clearGifCategoryCache,
  dedupeGifResults,
  fetchGifCategories,
  filenameFromUrl,
  normalizeCustomSearchUrl,
  readCachedGifCategories,
  searchGifs,
  type GifCategory,
} from "../gif-picker-search";

const EMPTY_ORIGINS: string[] = [];
const MAX_ADDITIONAL_CURSOR_PAGES = 20;
const GIF_SCROLL_CAP_MESSAGE = "Whoa there pardner, that's enough doom scrollin' for today.";
const GIF_RESULTS_EXHAUSTED_MESSAGE = "That's the last page of GIFs for this search.";
const GIF_TERMINAL_MESSAGE_THRESHOLD = 120;
const GIF_LOAD_MORE_THRESHOLD = 900;

export interface GifMasonryContext {
  isSending: boolean;
  canTrustOrigins: boolean;
  originPolicy: PickerPreviewOriginPolicy;
  loadedPreviews: Record<string, boolean>;
  onApprovePreviewOnce: (previewUrl: string) => void;
  onTrustOrigin: (origin: string) => void;
  onPreviewError: (previewUrl: string) => void;
  onPreviewLoad: (previewUrl: string) => void;
  onSelect: (gif: GifSearchResult) => Promise<void>;
}

type GifPickerTab = "gif" | "stickers";

interface UseGifPickerControllerArgs {
  enabled: boolean;
  remoteSearchEnabled: boolean;
  loadCategories?: boolean;
  authMode?: GifSearchAuthMode;
  useMatrixAuth?: boolean;
  customSearchUrl: string | null;
  customResults: GifSearchResult[];
  onSelect: (gif: GifSearchResult) => Promise<void>;
}

interface UseGifPickerControllerResult {
  activeTab: GifPickerTab;
  setActiveTab: (tab: GifPickerTab) => void;
  query: string;
  setQuery: (query: string) => void;
  selectCategory: (searchTerm: string) => void;
  categories: GifCategory[];
  isLoadingCategories: boolean;
  placeholder: string;
  activeResults: GifSearchResult[];
  untrustedOrigins: UntrustedPickerOriginSummary[];
  canTrustOrigins: boolean;
  onTrustOrigin: (origin: string) => void;
  isStickerTab: boolean;
  isSearching: boolean;
  hasPendingInitialResults: boolean;
  isLoadingMore: boolean;
  isSending: boolean;
  errorMessage: string | null;
  showTerminalMessage: boolean;
  terminalMessage: string | null;
  masonryRootRef: RefObject<HTMLDivElement | null>;
  masonryContext: GifMasonryContext;
}

function pickerPlaceholder(customSearchUrl: string | null, remoteSearchEnabled: boolean): string {
  if (!remoteSearchEnabled) return "Search custom media";
  if (!normalizeCustomSearchUrl(customSearchUrl)) return "Set custom GIF endpoint";
  return isKlipyGifSearchBaseUrl(customSearchUrl) ? "Search KLIPY" : "Search GIFs";
}

function stickerPlaceholder(): string {
  return "Search stickers";
}

export function useGifPickerController({
  enabled,
  remoteSearchEnabled,
  loadCategories = false,
  authMode,
  useMatrixAuth = false,
  customSearchUrl,
  customResults,
  onSelect,
}: UseGifPickerControllerArgs): UseGifPickerControllerResult {
  const resolvedAuthMode: GifSearchAuthMode = authMode ?? (useMatrixAuth ? "matrix_openid" : "none");
  const effectiveUseMatrixAuth = resolvedAuthMode === "matrix_openid";
  const [activeTab, setActiveTab] = useState<GifPickerTab>("gif");
  const [query, setQuery] = useState("");
  const [categories, setCategories] = useState<GifCategory[]>([]);
  const [isLoadingCategories, setIsLoadingCategories] = useState(false);
  const [results, setResults] = useState<GifSearchResult[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [hasReachedScrollCap, setHasReachedScrollCap] = useState(false);
  const [hasExhaustedResults, setHasExhaustedResults] = useState(false);
  const [isNearBottom, setIsNearBottom] = useState(false);
  const activeClientId = useClientStore((state) => state.activeClientId);
  const trustedOrigins = useTrustedRemoteGifOriginsStore((state) => (
    activeClientId && Object.hasOwn(state.originsByAccount, activeClientId)
      ? (state.originsByAccount[activeClientId] ?? EMPTY_ORIGINS)
      : EMPTY_ORIGINS
  ));
  const searchEndpointOrigin = useMemo(
    () => extractHttpsSearchEndpointOrigin(customSearchUrl),
    [customSearchUrl],
  );
  const [loadedPreviews, setLoadedPreviews] = useState<Record<string, boolean>>({});
  const [failedPreviews, setFailedPreviews] = useState<Record<string, boolean>>({});
  const [manualApprovedPreviews, setManualApprovedPreviews] = useState<Record<string, boolean>>({});
  const queryRef = useRef("");
  const immediateSearchQueryRef = useRef<string | null>(null);
  const debounceRef = useRef<number | null>(null);
  const masonryRootRef = useRef<HTMLDivElement | null>(null);
  const seenCursorRef = useRef<Set<string>>(new Set());
  const additionalPageCountRef = useRef(0);
  const loadMoreRequestIdRef = useRef(0);
  const searchRequestIdRef = useRef(0);
  const prevAuthModeRef = useRef<GifSearchAuthMode>(resolvedAuthMode);

  const cancelLoadingMore = useCallback(() => {
    loadMoreRequestIdRef.current += 1;
    setIsLoadingMore(false);
  }, []);

  const placeholder = useMemo(
    () => activeTab === "stickers"
      ? stickerPlaceholder()
      : pickerPlaceholder(customSearchUrl, remoteSearchEnabled),
    [activeTab, customSearchUrl, remoteSearchEnabled],
  );
  const visibleResults = useMemo(
    () => (results ?? []).filter((result) => !Object.hasOwn(failedPreviews, result.previewUrl)),
    [failedPreviews, results],
  );
  const visibleCustomResults = useMemo(() => {
    const trimmedQuery = query.trim().toLowerCase();
    return customResults.filter((result) => {
      if (Object.hasOwn(failedPreviews, result.previewUrl)) return false;
      if (!trimmedQuery) return true;
      const haystack = `${result.title ?? ""} ${filenameFromUrl(result.fullResUrl)}`.toLowerCase();
      return haystack.includes(trimmedQuery);
    });
  }, [customResults, failedPreviews, query]);
  const activeResults = activeTab === "stickers" ? visibleCustomResults : visibleResults;
  const isStickerTab = activeTab === "stickers";
  const canTrustOrigins = Boolean(activeClientId);
  const originPolicy = useMemo<PickerPreviewOriginPolicy>(() => ({
    searchEndpointOrigin,
    trustedOrigins,
    manuallyApprovedUrls: manualApprovedPreviews,
  }), [manualApprovedPreviews, searchEndpointOrigin, trustedOrigins]);
  const showingCategoriesPrompt = (
    enabled
    && remoteSearchEnabled
    && activeTab === "gif"
    && !query.trim()
    && categories.length > 0
  );
  const untrustedOrigins = useMemo(() => {
    if (showingCategoriesPrompt) {
      const categoryPreviews = categories.flatMap((category) => (
        category.imageUrl ? [{ previewUrl: category.imageUrl }] : []
      ));
      return summarizeUntrustedPickerOrigins(categoryPreviews, originPolicy);
    }
    return summarizeUntrustedPickerOrigins(activeResults, originPolicy);
  }, [activeResults, categories, originPolicy, showingCategoriesPrompt]);

  useEffect(() => {
    setManualApprovedPreviews({});
  }, [activeClientId]);

  useEffect(() => {
    if (prevAuthModeRef.current !== resolvedAuthMode && activeClientId) {
      clearGifCategoryCache(activeClientId);
    }
    prevAuthModeRef.current = resolvedAuthMode;
  }, [activeClientId, resolvedAuthMode]);

  const onApprovePreviewOnce = useCallback((previewUrl: string) => {
    setManualApprovedPreviews((current) => (
      Object.hasOwn(current, previewUrl) ? current : { ...current, [previewUrl]: true }
    ));
  }, []);

  const onTrustOrigin = useCallback((origin: string) => {
    if (!activeClientId) return;
    useTrustedRemoteGifOriginsStore.getState().trustOrigin(activeClientId, origin);
  }, [activeClientId]);

  const selectCategory = useCallback((searchTerm: string) => {
    const trimmed = searchTerm.trim();
    if (!trimmed) return;
    immediateSearchQueryRef.current = trimmed;
    setActiveTab("gif");
    setQuery(trimmed);
  }, []);

  useEffect(() => {
    if (
      !enabled
      || !remoteSearchEnabled
      || !loadCategories
      || activeTab !== "gif"
      || !normalizeCustomSearchUrl(customSearchUrl)
    ) {
      setIsLoadingCategories(false);
      if (!enabled || !remoteSearchEnabled || !normalizeCustomSearchUrl(customSearchUrl)) {
        setCategories([]);
      }
      return;
    }

    const cached = readCachedGifCategories(customSearchUrl, activeClientId, resolvedAuthMode);
    if (cached !== null) {
      setCategories(cached);
      setIsLoadingCategories(false);
      return;
    }

    let cancelled = false;
    setIsLoadingCategories(true);
    void fetchGifCategories(customSearchUrl, activeClientId, resolvedAuthMode)
      .then((nextCategories) => {
        if (cancelled) return;
        setCategories(nextCategories);
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingCategories(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [activeClientId, activeTab, customSearchUrl, enabled, loadCategories, remoteSearchEnabled, resolvedAuthMode]);

  useEffect(() => {
    queryRef.current = query;
  }, [query]);

  useEffect(() => {
    if (activeTab === "gif") return;
    setResults([]);
    setNextCursor(null);
    cancelLoadingMore();
    setErrorMessage(null);
    setIsSearching(false);
    setHasReachedScrollCap(false);
    setHasExhaustedResults(false);
    setIsNearBottom(false);
    setManualApprovedPreviews({});
    seenCursorRef.current = new Set();
    additionalPageCountRef.current = 0;
  }, [activeTab, cancelLoadingMore]);

  useEffect(() => () => {
    if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
  }, []);

  useEffect(() => {
    if (!enabled) {
      setQuery("");
      setResults([]);
      setNextCursor(null);
      cancelLoadingMore();
      setErrorMessage(null);
      setHasReachedScrollCap(false);
      setHasExhaustedResults(false);
      setIsNearBottom(false);
      setLoadedPreviews({});
      setFailedPreviews({});
      setManualApprovedPreviews({});
      seenCursorRef.current = new Set();
      additionalPageCountRef.current = 0;
      return;
    }

    const trimmedQuery = query.trim();
    if (activeTab === "stickers") {
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
      setResults([]);
      setNextCursor(null);
      cancelLoadingMore();
      setErrorMessage(null);
      setIsSearching(false);
      setHasReachedScrollCap(false);
      setHasExhaustedResults(false);
      setIsNearBottom(false);
      return;
    }

    if (!trimmedQuery) {
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
      setResults(null);
      setNextCursor(null);
      cancelLoadingMore();
      setErrorMessage(null);
      setIsSearching(false);
      setHasReachedScrollCap(false);
      setHasExhaustedResults(false);
      setIsNearBottom(false);
      setLoadedPreviews({});
      setFailedPreviews({});
      setManualApprovedPreviews({});
      seenCursorRef.current = new Set();
      additionalPageCountRef.current = 0;
      return;
    }

    if (!remoteSearchEnabled) {
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
      setResults([]);
      setNextCursor(null);
      cancelLoadingMore();
      setErrorMessage(null);
      setIsSearching(false);
      setHasReachedScrollCap(false);
      setHasExhaustedResults(false);
      setIsNearBottom(false);
      return;
    }

    if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    cancelLoadingMore();
    setNextCursor(null);
    setHasReachedScrollCap(false);
    setHasExhaustedResults(false);
    setIsNearBottom(false);
    seenCursorRef.current = new Set();
    additionalPageCountRef.current = 0;
    setErrorMessage(null);
    setResults(null);
    setIsSearching(true);
    setLoadedPreviews({});
    setFailedPreviews({});
    setManualApprovedPreviews({});
    const delayMs = immediateSearchQueryRef.current === trimmedQuery ? 0 : 350;
    immediateSearchQueryRef.current = null;
    const requestId = searchRequestIdRef.current + 1;
    searchRequestIdRef.current = requestId;
    const authOptions = { useMatrixAuth: effectiveUseMatrixAuth, clientId: activeClientId };
    const runSearch = () => {
      resetMasonryScroll(masonryRootRef.current);
      setIsNearBottom(false);
      setIsSearching(true);
      setErrorMessage(null);
      void searchGifs(trimmedQuery, customSearchUrl, undefined, authOptions)
        .then((response) => {
          if (searchRequestIdRef.current !== requestId || queryRef.current.trim() !== trimmedQuery) return;
          setResults(response.results);
          seenCursorRef.current = new Set(response.next ? [response.next] : []);
          additionalPageCountRef.current = 0;
          setNextCursor(response.next);
          setHasReachedScrollCap(false);
          setHasExhaustedResults(!response.next);
          setIsNearBottom(false);
          setLoadedPreviews({});
          setFailedPreviews({});
        })
        .catch((error: unknown) => {
          if (searchRequestIdRef.current !== requestId || queryRef.current.trim() !== trimmedQuery) return;
          setResults([]);
          setNextCursor(null);
          setErrorMessage(error instanceof Error ? error.message : "GIF search failed");
          setHasReachedScrollCap(false);
          setHasExhaustedResults(false);
          setIsNearBottom(false);
          setLoadedPreviews({});
          setFailedPreviews({});
          seenCursorRef.current = new Set();
          additionalPageCountRef.current = 0;
        })
        .finally(() => {
          if (searchRequestIdRef.current === requestId && queryRef.current.trim() === trimmedQuery) {
            setIsSearching(false);
          }
        });
    };
    if (delayMs === 0) {
      debounceRef.current = null;
      runSearch();
    } else {
      debounceRef.current = window.setTimeout(runSearch, delayMs);
    }
  }, [activeClientId, activeTab, cancelLoadingMore, customSearchUrl, effectiveUseMatrixAuth, enabled, query, remoteSearchEnabled, resolvedAuthMode]);

  const loadMore = useCallback(async () => {
    if (activeTab !== "gif" || !remoteSearchEnabled || !nextCursor || isLoadingMore || !query.trim()) return;
    if (hasReachedScrollCap) return;
    const requestId = loadMoreRequestIdRef.current + 1;
    loadMoreRequestIdRef.current = requestId;
    setIsLoadingMore(true);
    try {
      let cursor: string | null = nextCursor;
      let resolvedNextCursor: string | null = null;
      let exhaustedResults = false;

      while (cursor) {
        if (additionalPageCountRef.current >= MAX_ADDITIONAL_CURSOR_PAGES) {
          resolvedNextCursor = null;
          setHasReachedScrollCap(true);
          setHasExhaustedResults(false);
          break;
        }

        const response = await searchGifs(
          query.trim(),
          customSearchUrl,
          cursor,
          { useMatrixAuth: effectiveUseMatrixAuth, clientId: activeClientId },
        );
        if (loadMoreRequestIdRef.current !== requestId || queryRef.current.trim() !== query.trim()) return;
        additionalPageCountRef.current += 1;

        let appendedCount = 0;
        setResults((current) => {
          const merged = dedupeGifResults([...(current ?? []), ...response.results]);
          appendedCount = merged.length - (current?.length ?? 0);
          return merged;
        });

        if (!response.next || response.next === cursor || seenCursorRef.current.has(response.next)) {
          resolvedNextCursor = null;
          exhaustedResults = true;
          break;
        }

        seenCursorRef.current.add(response.next);
        resolvedNextCursor = response.next;

        if (appendedCount > 0) {
          break;
        }

        cursor = response.next;
      }

      setNextCursor(resolvedNextCursor);
      if (!resolvedNextCursor && !hasReachedScrollCap) {
        setHasExhaustedResults(exhaustedResults);
      }
    } catch {
      // Keep existing visible results on pagination failures.
    } finally {
      if (loadMoreRequestIdRef.current === requestId) {
        setIsLoadingMore(false);
      }
    }
  }, [activeClientId, activeTab, customSearchUrl, effectiveUseMatrixAuth, hasReachedScrollCap, isLoadingMore, nextCursor, query, remoteSearchEnabled, resolvedAuthMode]);

  const syncScrollState = useCallback(() => {
    const root = masonryRootRef.current;
    if (!root) {
      setIsNearBottom(false);
      return;
    }

    const scroller = resolveMasonryScroller(root);
    if (!scroller) {
      setIsNearBottom(false);
      return;
    }

    const remaining = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    setIsNearBottom(remaining <= GIF_TERMINAL_MESSAGE_THRESHOLD);

    if (activeTab !== "gif") return;
    if (!nextCursor || isLoadingMore || hasReachedScrollCap || hasExhaustedResults) return;

    if (remaining <= GIF_LOAD_MORE_THRESHOLD) {
      void loadMore();
    }
  }, [activeTab, hasExhaustedResults, hasReachedScrollCap, isLoadingMore, loadMore, nextCursor]);

  useEffect(() => {
    syncScrollState();
    const intervalId = window.setInterval(syncScrollState, 350);
    return () => {
      window.clearInterval(intervalId);
    };
  }, [syncScrollState]);

  const masonryContext = useMemo<GifMasonryContext>(() => ({
    isSending,
    canTrustOrigins,
    originPolicy,
    loadedPreviews,
    onApprovePreviewOnce,
    onTrustOrigin,
    onPreviewError: (previewUrl) => {
      setFailedPreviews((current) => ({ ...current, [previewUrl]: true }));
    },
    onPreviewLoad: (previewUrl) => {
      setLoadedPreviews((current) => ({ ...current, [previewUrl]: true }));
    },
    onSelect: async (gif) => {
      setIsSending(true);
      try {
        await onSelect(gif);
      } finally {
        setIsSending(false);
      }
    },
  }), [canTrustOrigins, isSending, loadedPreviews, onApprovePreviewOnce, onSelect, onTrustOrigin, originPolicy]);

  const terminalMessage = hasReachedScrollCap
    ? GIF_SCROLL_CAP_MESSAGE
    : hasExhaustedResults
      ? GIF_RESULTS_EXHAUSTED_MESSAGE
      : null;
  const showTerminalMessage = activeTab === "gif" && !isLoadingMore && isNearBottom && terminalMessage !== null;

  return {
    activeTab,
    setActiveTab,
    query,
    setQuery,
    selectCategory,
    categories,
    isLoadingCategories,
    placeholder,
    activeResults,
    untrustedOrigins,
    canTrustOrigins,
    onTrustOrigin,
    isStickerTab,
    isSearching,
    hasPendingInitialResults: isSearching && results === null,
    isLoadingMore,
    isSending,
    errorMessage,
    showTerminalMessage,
    terminalMessage,
    masonryRootRef,
    masonryContext,
  };
}
