import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  classifyPickerPreview,
  type PickerPreviewOriginPolicy,
} from "./gif-picker-origin-policy";
import type { GifCategory } from "./gif-picker-search";
import { useProxiedGifPreview } from "./use-proxied-gif-preview";

const CATEGORY_LOADING_SKELETONS = Array.from({ length: 8 }, (_, index) => index);

interface GifCategoryCardProps {
  category: GifCategory;
  originPolicy: PickerPreviewOriginPolicy;
  disabled: boolean;
  onSelect: (searchTerm: string) => void;
}

function GifCategoryCard({
  category,
  originPolicy,
  disabled,
  onSelect,
}: GifCategoryCardProps) {
  const { t } = useTranslation();
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  const imageUrl = category.imageUrl && failedUrl !== category.imageUrl ? category.imageUrl : null;
  const classification = imageUrl ? classifyPickerPreview(imageUrl, originPolicy) : null;
  const allowCoverLoad = Boolean(
    imageUrl && classification && (classification.kind === "direct" || classification.kind === "allowed"),
  );
  const handleError = useCallback((url: string) => {
    setFailedUrl(url);
  }, []);
  const proxiedSrc = useProxiedGifPreview(allowCoverLoad ? imageUrl : null, handleError);
  const isLoaded = Boolean(proxiedSrc && loadedSrc === proxiedSrc);

  return (
    <Button
      type="button"
      variant="ghost"
      disabled={disabled}
      data-gif-category-tile={category.searchTerm}
      aria-label={t("timeline.gifPicker.categories.browseAria", {
        defaultValue: "Browse {{category}} GIFs",
        category: category.name,
      })}
      onClick={() => onSelect(category.searchTerm)}
      className="group relative flex h-24 w-full items-center justify-center overflow-hidden rounded-lg border border-border/60 bg-gradient-to-br from-muted via-muted/80 to-secondary/60 p-0 text-center transition-transform duration-150 hover:scale-[1.015] hover:border-border focus-visible:ring-2"
    >
      {proxiedSrc && (
        <img
          src={proxiedSrc}
          data-gif-category-image={category.searchTerm}
          alt=""
          loading="lazy"
          onLoad={() => setLoadedSrc(proxiedSrc)}
          onError={() => {
            if (imageUrl) setFailedUrl(imageUrl);
          }}
          className={`absolute inset-0 h-full w-full object-cover transition-opacity duration-200 ${
            isLoaded ? "opacity-100" : "opacity-0"
          }`}
        />
      )}
      <div
        className={`absolute inset-0 transition-colors duration-150 ${
          isLoaded
            ? "bg-black/45 group-hover:bg-black/30"
            : "bg-black/15 group-hover:bg-black/25"
        }`}
      />
      <span
        className={`relative z-10 max-w-full truncate px-2 text-sm font-semibold tracking-tight ${
          isLoaded ? "text-white drop-shadow-sm" : "text-foreground"
        }`}
      >
        {category.name}
      </span>
    </Button>
  );
}

interface GifPickerCategoriesGridProps {
  categories: readonly GifCategory[];
  isLoading: boolean;
  originPolicy: PickerPreviewOriginPolicy;
  disabled: boolean;
  onSelectCategory: (searchTerm: string) => void;
}

export function GifPickerCategoriesGrid({
  categories,
  isLoading,
  originPolicy,
  disabled,
  onSelectCategory,
}: GifPickerCategoriesGridProps) {
  if (isLoading && categories.length === 0) {
    return (
      <div
        data-gif-categories-loading="true"
        className="grid h-[28rem] grid-cols-2 content-start gap-2 overflow-y-auto px-1 pb-2 scrollbar-thin scrollbar-track-transparent scrollbar-thumb-muted"
      >
        {CATEGORY_LOADING_SKELETONS.map((index) => (
          <div
            key={index}
            data-gif-category-skeleton="true"
            className="h-24 w-full animate-pulse rounded-lg bg-muted"
          />
        ))}
      </div>
    );
  }

  return (
    <div
      data-gif-categories-grid="true"
      className="grid h-[28rem] grid-cols-2 content-start gap-2 overflow-y-auto px-1 pb-2 scrollbar-thin scrollbar-track-transparent scrollbar-thumb-muted"
    >
      {categories.map((category) => (
        <GifCategoryCard
          key={category.searchTerm}
          category={category}
          originPolicy={originPolicy}
          disabled={disabled}
          onSelect={onSelectCategory}
        />
      ))}
    </div>
  );
}
