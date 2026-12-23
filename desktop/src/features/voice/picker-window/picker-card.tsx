import { AppWindow, Check, Monitor, Volume2 } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { ChoiceCardButton } from "@/components/ui/choice-card-button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { PickerStrings, PickerVideoCard } from "./picker-api";

interface StableThumbnailProps {
  src: string | null;
  kind: "screen" | "window";
  hasLoadedPreviews: boolean;
}

function StableThumbnail({ src, kind, hasLoadedPreviews }: StableThumbnailProps) {
  const [displayedSrc, setDisplayedSrc] = useState<string | null>(null);
  const expectedSrcRef = useRef<string | null>(null);

  useEffect(() => {
    expectedSrcRef.current = src;
    if (!src) {
      setDisplayedSrc(null);
      return;
    }

    let cancelled = false;
    const loader = new Image();
    loader.src = src;

    const commit = () => {
      if (cancelled || expectedSrcRef.current !== src) return;
      setDisplayedSrc(src);
    };

    if (typeof loader.decode === "function") {
      void loader.decode().then(commit, commit);
    } else {
      loader.onload = commit;
      loader.onerror = commit;
    }

    return () => {
      cancelled = true;
    };
  }, [src]);

  if (displayedSrc) {
    return (
      <img
        src={displayedSrc}
        alt=""
        draggable={false}
        className="h-full w-full object-contain animate-in fade-in-0 duration-200 motion-reduce:animate-none"
      />
    );
  }

  if (!hasLoadedPreviews || Boolean(src)) {
    return (
      <Skeleton
        data-slot="card-thumbnail-skeleton"
        className="h-full w-full rounded-none"
      />
    );
  }

  const FallbackIcon = kind === "screen" ? Monitor : AppWindow;
  return (
    <div className="flex h-full w-full items-center justify-center text-muted-foreground/50 animate-in fade-in-0 duration-150 motion-reduce:animate-none">
      <FallbackIcon aria-hidden="true" className="h-7 w-7" />
    </div>
  );
}

export interface PickerSourceCardProps {
  card: PickerVideoCard;
  selected: boolean;
  tabIndex: number;
  disabled: boolean;
  hasLoadedPreviews: boolean;
  strings: PickerStrings;
  cardRef: (node: HTMLButtonElement | null) => void;
  onSelect: (key: string) => void;
  onDoubleClick: (key: string) => void;
  onFocus: (key: string) => void;
}

function formatScreenSpecs(card: PickerVideoCard): string | null {
  if (card.kind !== "screen") return null;
  const parts: string[] = [];
  if (card.resolutionLabel) parts.push(card.resolutionLabel);
  if (card.frequency) parts.push(`${card.frequency} Hz`);
  return parts.length > 0 ? parts.join(" \u00B7 ") : null;
}

export const PickerSourceCard = memo(function PickerSourceCard({
  card,
  selected,
  tabIndex,
  disabled,
  hasLoadedPreviews,
  strings,
  cardRef,
  onSelect,
  onDoubleClick,
  onFocus,
}: PickerSourceCardProps) {
  const screenSpecs = formatScreenSpecs(card);
  const tooltip = card.subtitle ? `${card.title} \u2014 ${card.subtitle}` : card.title;
  const showWindowIconSkeleton = card.kind === "window" && !card.appIconDataUrl && !hasLoadedPreviews;

  return (
    <ChoiceCardButton
      ref={cardRef}
      selected={selected}
      contentAlignment="start"
      role="option"
      aria-pressed={undefined}
      aria-selected={selected}
      data-card-key={card.key}
      tabIndex={tabIndex}
      disabled={disabled}
      title={tooltip}
      className={cn(
        "flex-col items-stretch gap-2 overflow-hidden rounded-xl p-2 text-left animate-in fade-in-0 duration-150 motion-reduce:animate-none",
        selected && "ring-2 ring-primary/60",
      )}
      onClick={() => onSelect(card.key)}
      onDoubleClick={() => onDoubleClick(card.key)}
      onFocus={() => onFocus(card.key)}
    >
      <div className="relative aspect-video w-full overflow-hidden rounded-lg bg-muted/70">
        <StableThumbnail
          src={card.thumbnailDataUrl}
          kind={card.kind}
          hasLoadedPreviews={hasLoadedPreviews}
        />

        <div className="pointer-events-none absolute left-2 top-2 flex items-center gap-1">
          {selected && (
            <span
              data-slot="card-selected-badge"
              aria-hidden="true"
              className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-sm"
            >
              <Check className="h-3 w-3" />
            </span>
          )}
          {card.kind === "screen" && card.isPrimary && (
            <Badge
              variant="secondary"
              data-slot="card-primary-badge"
              className="h-5 rounded-md bg-background/85 px-1.5 py-0 text-[10px] font-medium text-foreground"
            >
              {strings.primaryBadge}
            </Badge>
          )}
          {card.isLive && (
            <Badge
              variant="destructive"
              data-slot="card-live-badge"
              className="h-5 rounded-md px-1.5 py-0 text-[10px] font-semibold"
            >
              {strings.liveBadge}
            </Badge>
          )}
        </div>

        {card.kind === "window" && card.hasMatchedAudio && (
          <div className="pointer-events-none absolute right-2 top-2 animate-in fade-in-0 duration-150 motion-reduce:animate-none">
            <span
              data-slot="card-audio-badge"
              aria-hidden="true"
              className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-background/85 text-foreground shadow-sm"
            >
              <Volume2 className="h-3 w-3" />
            </span>
          </div>
        )}

        {screenSpecs && (
          <div className="pointer-events-none absolute bottom-2 right-2">
            <span
              data-slot="card-spec-pill"
              className="rounded-md bg-background/85 px-1.5 py-0.5 text-[10px] font-medium text-foreground"
            >
              {screenSpecs}
            </span>
          </div>
        )}
      </div>

      <div className="flex w-full min-w-0 items-center gap-2 px-0.5">
        {card.appIconDataUrl && (
          <img
            src={card.appIconDataUrl}
            alt=""
            draggable={false}
            className="h-4 w-4 shrink-0 rounded-xs object-contain animate-in fade-in-0 duration-150 motion-reduce:animate-none"
          />
        )}
        {showWindowIconSkeleton && (
          <Skeleton className="h-4 w-4 shrink-0 rounded-xs" />
        )}
        <div className="min-w-0 flex-1">
          <span
            data-slot="card-title"
            className="block truncate text-xs font-medium text-foreground"
          >
            {card.title}
          </span>
          {card.subtitle && (
            <span
              data-slot="card-subtitle"
              className="block truncate text-[11px] text-muted-foreground"
            >
              {card.subtitle}
            </span>
          )}
        </div>
      </div>
    </ChoiceCardButton>
  );
});
