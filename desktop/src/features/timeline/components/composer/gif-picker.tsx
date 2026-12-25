import { useEffect, useRef, type WheelEvent } from "react";
import type { GifSearchAuthMode } from "@/core/types";
import { Search, X } from "lucide-react";
import { VirtuosoMasonry } from "@virtuoso.dev/masonry";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { GifPickerCategoriesGrid } from "./gif-picker-categories-grid";
import {
  compactGifPickerContentState,
  fullGifPickerContentState,
} from "./gif-picker-render-state";
import {
  FULL_PICKER_LOADING_SKELETONS,
  GifMasonryItem,
  type GifMasonryItemData,
} from "./gif-picker-masonry";
import { classifyPickerPreview, extractRemoteHostname } from "./gif-picker-origin-policy";
import { filenameFromUrl } from "./gif-picker-search";
import { GifPickerTabs } from "./gif-picker-tabs";
import { GifPickerUntrustedBanner } from "./gif-picker-untrusted-banner";
import { useGifPickerController, type GifMasonryContext } from "./hooks/use-gif-picker-controller";
import { useProxiedGifPreview } from "./use-proxied-gif-preview";
import { SimpleTooltip } from "@/components/ui/tooltip";

const MAX_COMPACT_GIF_RESULTS = 20;
const COMPACT_GIF_LOADING_SKELETONS = [112, 148, 96, 132, 120];
const COMPACT_GIF_WHEEL_LINE_HEIGHT = 24;
const WHEEL_DELTA_LINE = 1;
const WHEEL_DELTA_PAGE = 2;

export interface GifSearchResult {
  id?: string;
  title?: string;
  previewUrl: string;
  fullResUrl: string;
  width: number;
  height: number;
  mimeType: string;
}

interface GifPickerProps {
  enabled: boolean;
  remoteSearchEnabled?: boolean;
  authMode?: GifSearchAuthMode;
  useMatrixAuth?: boolean;
  customSearchUrl: string | null;
  customResults?: GifSearchResult[];
  onSelect: (gif: GifSearchResult) => Promise<void>;
}

interface CompactGifPickerProps extends GifPickerProps {
  query: string;
  resultLimit?: number;
}

function compactGifWheelDelta(event: WheelEvent<HTMLDivElement>, container: HTMLDivElement): number {
  if (event.deltaMode === WHEEL_DELTA_LINE) {
    return event.deltaY * COMPACT_GIF_WHEEL_LINE_HEIGHT;
  }
  if (event.deltaMode === WHEEL_DELTA_PAGE) {
    return event.deltaY * container.clientWidth;
  }
  return event.deltaY;
}

function handleCompactHorizontalWheel(event: WheelEvent<HTMLDivElement>) {
  if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || event.deltaY === 0) return;

  const container = event.currentTarget;
  const maxScrollLeft = container.scrollWidth - container.clientWidth;
  if (maxScrollLeft <= 0) return;

  const nextScrollLeft = Math.max(0, Math.min(maxScrollLeft, container.scrollLeft + compactGifWheelDelta(event, container)));
  if (nextScrollLeft === container.scrollLeft) return;

  container.scrollLeft = nextScrollLeft;
  event.preventDefault();
}

export function GifPicker({
  enabled,
  remoteSearchEnabled = enabled,
  authMode,
  useMatrixAuth = false,
  customSearchUrl,
  customResults = [],
  onSelect,
}: GifPickerProps) {
  const { t } = useTranslation();
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const {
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
    hasPendingInitialResults,
    isLoadingMore,
    isSending,
    errorMessage,
    showTerminalMessage,
    terminalMessage,
    masonryRootRef,
    masonryContext,
  } = useGifPickerController({
    enabled,
    remoteSearchEnabled,
    loadCategories: true,
    authMode,
    useMatrixAuth,
    customSearchUrl,
    customResults,
    onSelect,
  });
  let masonryData: GifMasonryItemData[] = activeResults;
  if (isSearching && hasPendingInitialResults) {
    masonryData = FULL_PICKER_LOADING_SKELETONS;
  } else if (isLoadingMore) {
    masonryData = [...activeResults, ...FULL_PICKER_LOADING_SKELETONS];
  }

  const contentState = fullGifPickerContentState({
    enabled,
    isStickerTab,
    query,
    isSearching,
    hasPendingInitialResults,
    errorMessage,
    resultCount: activeResults.length,
  });

  const masonryGrid = (
    <div ref={masonryRootRef}>
      <VirtuosoMasonry
        data={masonryData}
        columnCount={2}
        context={masonryContext}
        ItemContent={GifMasonryItem}
        className="scrollbar-thin scrollbar-track-transparent scrollbar-thumb-muted"
        style={{ height: "28rem" }}
      />
    </div>
  );

  const renderContent = () => {
    switch (contentState) {
      case "disabled-stickers":
        return (
          <div className="px-4 py-8 text-center text-sm text-muted-foreground">
            {t("timeline.gifPicker.empty.noCustomStickers", {
              defaultValue: "No custom stickers available in this room.",
            })}
          </div>
        );
      case "disabled-gifs":
        return (
          <div className="px-4 py-8 text-center text-sm text-muted-foreground">
            {t("timeline.gifPicker.empty.disabled", {
              defaultValue: "Enable GIF search and configure a custom endpoint in settings to use the picker.",
            })}
          </div>
        );
      case "empty-stickers":
        return (
          <div className="px-4 py-8 text-center text-sm text-muted-foreground">
            {t("timeline.gifPicker.empty.noStickersMatched", { defaultValue: "No stickers matched your search." })}
          </div>
        );
      case "search-prompt":
        if (remoteSearchEnabled && (categories.length > 0 || isLoadingCategories)) {
          return (
            <GifPickerCategoriesGrid
              categories={categories}
              isLoading={isLoadingCategories}
              originPolicy={masonryContext.originPolicy}
              disabled={isSending}
              onSelectCategory={(searchTerm) => {
                selectCategory(searchTerm);
                searchInputRef.current?.focus();
              }}
            />
          );
        }
        return (
          <div className="px-4 py-8 text-center text-sm text-muted-foreground">
            {t("timeline.gifPicker.empty.searchPrompt", {
              defaultValue: "Search for a GIF to send its URL into the room.",
            })}
          </div>
        );
      case "loading":
        return masonryGrid;
      case "error":
        return (
          <div className="rounded-md bg-destructive/8 px-4 py-3 text-sm text-destructive">
            {errorMessage}
          </div>
        );
      case "empty-gifs":
        return (
          <div className="px-4 py-8 text-center text-sm text-muted-foreground">
            {t("timeline.gifPicker.empty.noGifsMatched", { defaultValue: "No GIFs matched your search." })}
          </div>
        );
      case "results":
        return masonryGrid;
    }
  };

  return (
    <div className="w-[24rem] overflow-hidden rounded-2xl border border-border bg-card shadow-2xl">
      <div className="bg-popover">
        <div className="px-2 pt-2">
          <GifPickerTabs activeTab={activeTab} onChange={setActiveTab} />
        </div>
        <div className="px-2 pb-1 pt-2">
          <div className="relative overflow-hidden rounded-md bg-muted/70">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={searchInputRef}
              autoFocus
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={enabled
                ? placeholder
                : t("timeline.gifPicker.disabledPlaceholder", { defaultValue: "GIF search disabled in settings" })}
              disabled={!enabled || isSending}
              className={`h-9 border-0 bg-transparent pl-9 shadow-none focus-visible:ring-0 ${
                query ? "pr-8" : "pr-3"
              }`}
            />
            {query && enabled && !isSending && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t("timeline.gifPicker.actions.clearSearch", { defaultValue: "Clear GIF search" })}
                onClick={() => {
                  setQuery("");
                  searchInputRef.current?.focus();
                }}
                className="absolute right-1 top-1/2 h-7 w-7 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
        </div>

        <div className="px-2 pb-2">
          {(contentState === "results" || contentState === "search-prompt") && untrustedOrigins.length > 0 && (
            <GifPickerUntrustedBanner
              origins={untrustedOrigins}
              canTrustOrigins={canTrustOrigins}
              onTrustOrigin={onTrustOrigin}
            />
          )}
          {renderContent()}

          <div
            className={`overflow-hidden text-center text-sm text-muted-foreground transition-[max-height,opacity,padding] duration-200 ease-out ${
              showTerminalMessage ? "max-h-16 px-4 py-3 opacity-100" : "max-h-0 px-4 py-0 opacity-0"
            }`}
          >
            {terminalMessage}
          </div>
        </div>
      </div>
    </div>
  );
}

function CompactGifOption({
  result,
  isSending,
  masonryContext,
}: {
  result: GifSearchResult;
  isSending: boolean;
  masonryContext: GifMasonryContext;
}) {
  const { t } = useTranslation();
  const previewKey = result.previewUrl;
  const classification = classifyPickerPreview(previewKey, masonryContext.originPolicy);
  const shouldRequestPreview = classification.kind !== "untrusted";
  const proxiedSrc = useProxiedGifPreview(
    shouldRequestPreview ? previewKey : null,
    masonryContext.onPreviewError,
  );
  const width = Math.max(72, Math.min(188, 96 * (result.width / result.height)));

  if (classification.kind === "untrusted") {
    return (
      <div
        data-composer-compact-gif-placeholder
        data-gif-untrusted-origin={classification.origin}
        className="flex h-24 w-40 shrink-0 flex-col items-center justify-center gap-1 rounded-md border border-border/70 bg-muted/45 px-2 text-center"
      >
        <SimpleTooltip content={classification.origin}>
          <span className="w-full truncate font-mono text-xs text-muted-foreground">
            {classification.host}
          </span>
        </SimpleTooltip>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => masonryContext.onApprovePreviewOnce(previewKey)}
            className="h-6 px-2 text-xs"
          >
            {t("timeline.gifPicker.untrustedOrigins.loadCompact", { defaultValue: "Load" })}
          </Button>
          {masonryContext.canTrustOrigins && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => masonryContext.onTrustOrigin(classification.origin)}
              aria-label={t("timeline.gifPicker.untrustedOrigins.allowHostAria", {
                defaultValue: "Always load images from {{origin}}",
                origin: classification.origin,
              })}
              className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
            >
              {t("timeline.gifPicker.untrustedOrigins.allowCompact", { defaultValue: "Allow" })}
            </Button>
          )}
        </div>
      </div>
    );
  }

  const isPreviewLoaded = Object.hasOwn(masonryContext.loadedPreviews, previewKey);
  const previewOpacityClass = isPreviewLoaded ? "opacity-100" : "opacity-0";
  const destinationHost = extractRemoteHostname(result.fullResUrl);
  const sendTooltip = destinationHost
    ? t("timeline.gifPicker.actions.sendGifUrlFromHost", {
      defaultValue: "Send GIF URL · {{host}}",
      host: destinationHost,
    })
    : t("timeline.gifPicker.actions.sendGifUrl", { defaultValue: "Send GIF URL" });

  return (
    <SimpleTooltip content={sendTooltip}>
      <Button
        data-composer-compact-gif-option
        type="button"
        variant="ghost"
        disabled={isSending}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          void masonryContext.onSelect(result);
        }}
        className="relative block h-24 shrink-0 overflow-hidden rounded-md bg-muted p-0 disabled:cursor-wait disabled:opacity-60"
        style={{ width }}
        aria-label={result.title ?? filenameFromUrl(result.fullResUrl)}
      >
        {!isPreviewLoaded && (
          <div className="absolute inset-0 animate-pulse bg-muted" />
        )}
        {proxiedSrc && (
          <img
            src={proxiedSrc}
            data-gif-preview-url={result.previewUrl}
            alt=""
            loading="lazy"
            width={result.width}
            height={result.height}
            onLoad={() => {
              masonryContext.onPreviewLoad(previewKey);
            }}
            onError={() => {
              masonryContext.onPreviewError(previewKey);
            }}
            className={`absolute inset-0 h-full w-full object-cover ${previewOpacityClass}`}
          />
        )}
      </Button>
    </SimpleTooltip>
  );
}

export function CompactGifPicker({
  enabled,
  remoteSearchEnabled = enabled,
  authMode,
  useMatrixAuth = false,
  customSearchUrl,
  customResults = [],
  query,
  resultLimit = MAX_COMPACT_GIF_RESULTS,
  onSelect,
}: CompactGifPickerProps) {
  const { t } = useTranslation();
  const compactResultsRef = useRef<HTMLDivElement | null>(null);
  const {
    query: controllerQuery,
    setQuery,
    activeResults,
    untrustedOrigins,
    canTrustOrigins,
    onTrustOrigin,
    isSearching,
    hasPendingInitialResults,
    isSending,
    errorMessage,
    masonryContext,
  } = useGifPickerController({
    enabled,
    remoteSearchEnabled,
    authMode,
    useMatrixAuth,
    customSearchUrl,
    customResults,
    onSelect,
  });
  const trimmedQuery = query.trim();
  const visibleResults = activeResults.slice(0, Math.max(1, resultLimit));
  const contentState = compactGifPickerContentState({
    enabled,
    trimmedQuery,
    isSearching,
    hasPendingInitialResults,
    errorMessage,
    resultCount: visibleResults.length,
  });

  useEffect(() => {
    if (!enabled) return;
    if (controllerQuery !== query) setQuery(query);
  }, [controllerQuery, enabled, query, setQuery]);

  useEffect(() => {
    if (!enabled) return;
    if (compactResultsRef.current) compactResultsRef.current.scrollLeft = 0;
  }, [enabled, trimmedQuery]);

  const compactSkeletonStrip = (
    <div
      onWheel={handleCompactHorizontalWheel}
      className="flex gap-3 overflow-x-auto p-3 scrollbar-thin scrollbar-track-transparent scrollbar-thumb-muted"
    >
      {COMPACT_GIF_LOADING_SKELETONS.map((width, index) => (
        <div
          key={index}
          data-gif-loading-skeleton="true"
          className="h-24 shrink-0 animate-pulse rounded-md bg-muted"
          style={{ width }}
        />
      ))}
    </div>
  );

  const renderContent = () => {
    switch (contentState) {
      case "disabled":
        return (
          <div className="px-4 py-6 text-sm text-muted-foreground">
            {t("timeline.gifPicker.empty.disabled", {
              defaultValue: "Enable GIF search and configure a custom endpoint in settings to use the picker.",
            })}
          </div>
        );
      case "search-prompt":
        return (
          <div className="px-4 py-6 text-sm text-muted-foreground">
            {t("timeline.gifPicker.empty.searchPrompt", {
              defaultValue: "Search for a GIF to send its URL into the room.",
            })}
          </div>
        );
      case "loading":
        return compactSkeletonStrip;
      case "error":
        return (
          <div className="m-3 rounded-md bg-destructive/8 px-4 py-3 text-sm text-destructive">
            {errorMessage}
          </div>
        );
      case "empty":
        return (
          <div className="px-4 py-6 text-sm text-muted-foreground">
            {t("timeline.gifPicker.empty.noGifsMatched", { defaultValue: "No GIFs matched your search." })}
          </div>
        );
      case "results":
        return (
          <div
            ref={compactResultsRef}
            onWheel={handleCompactHorizontalWheel}
            className="flex gap-3 overflow-x-auto p-3 scrollbar-thin scrollbar-track-transparent scrollbar-thumb-muted"
          >
            {visibleResults.map((result) => (
              <CompactGifOption
                key={result.fullResUrl}
                result={result}
                isSending={isSending}
                masonryContext={masonryContext}
              />
            ))}
          </div>
        );
    }
  };

  return (
    <div className="composer-autocomplete-enter w-full overflow-hidden rounded-xl border border-border bg-card shadow-xl">
      <div className="truncate border-b border-border/80 px-3 py-2 text-xs font-semibold uppercase text-muted-foreground">
        {trimmedQuery ? `GIF CONTENT MATCHING ${trimmedQuery}` : "GIF CONTENT"}
      </div>
      {contentState === "results" && (
        <GifPickerUntrustedBanner
          origins={untrustedOrigins}
          canTrustOrigins={canTrustOrigins}
          onTrustOrigin={onTrustOrigin}
          compact
        />
      )}
      {renderContent()}
    </div>
  );
}
