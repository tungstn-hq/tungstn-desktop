import { useEffect, useMemo, useRef } from "react";
import type { ReactElement } from "react";
import Picker from "@emoji-mart/react";
import data from "@emoji-mart/data";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useResolvedThemePolarity } from "@/features/theming";
import { cn } from "@/lib/utils";
import {
  selectPortableEmoticonMxcUrl,
  selectPreferredEmoticonUrl,
  type EffectiveEmoticonEntry,
} from "./emoticons";
import { scopedEmoticonUrl } from "./media-thumbnail-cache-url";

export const EMOJI_PICKER_MAX_FREQUENT_ROWS = 2;
export const EMOJI_PICKER_PER_LINE = 8;
export const EMOJI_MART_FREQUENT_CHANGED_EVENT = "tungstn:emoji-mart-frequent-changed";

const ROOM_EMOJI_PREFIX = "room-";
const FLOATING_EMOJI_PICKER_WIDTH = 352;
const FLOATING_EMOJI_PICKER_HEIGHT = 440;
const FLOATING_EMOJI_PICKER_GAP = 8;

interface EmojiMartSelection {
  native?: string;
  id?: string;
}

interface EmojiMartCustomEmoji {
  id: string;
  name: string;
  keywords: string[];
  skins: Array<{ src: string }>;
}

interface EmojiMartCustomCategory {
  id: string;
  name: string;
  emojis: EmojiMartCustomEmoji[];
}

interface IndexedCustomEmoji {
  entry: EffectiveEmoticonEntry;
  previewUrl: string;
  mxcUrl: string | null;
}

export type EmojiPickerSelection =
  | {
      kind: "native";
      value: string;
    }
  | {
      kind: "custom";
      value: string;
      shortcode: string;
      entry: EffectiveEmoticonEntry | null;
      previewUrl: string | null;
      mxcUrl: string | null;
    };

export interface EmojiPickerProps {
  clientId?: string;
  entries: EffectiveEmoticonEntry[];
  onSelect: (value: string, selection: EmojiPickerSelection) => void;
  className?: string;
}

export interface FloatingEmojiPickerPopoverProps extends EmojiPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactElement;
  modal?: boolean;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  collisionPadding?: number;
  contentClassName?: string;
}

export function notifyEmojiMartFrequentChanged(): void {
  window.dispatchEvent(new Event(EMOJI_MART_FREQUENT_CHANGED_EVENT));
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

export function floatingEmojiPickerPosition(anchorRect: DOMRect): { top: number; left: number } {
  const maxTop = window.innerHeight - FLOATING_EMOJI_PICKER_GAP - FLOATING_EMOJI_PICKER_HEIGHT;
  const maxLeft = window.innerWidth - FLOATING_EMOJI_PICKER_GAP - FLOATING_EMOJI_PICKER_WIDTH;
  const aboveTop = anchorRect.top - FLOATING_EMOJI_PICKER_GAP - FLOATING_EMOJI_PICKER_HEIGHT;
  const belowTop = anchorRect.bottom + FLOATING_EMOJI_PICKER_GAP;
  const hasRoomAbove = aboveTop >= FLOATING_EMOJI_PICKER_GAP;
  const hasRoomBelow = belowTop + FLOATING_EMOJI_PICKER_HEIGHT <= window.innerHeight - FLOATING_EMOJI_PICKER_GAP;
  let preferredTop = window.innerHeight - anchorRect.bottom >= anchorRect.top ? belowTop : aboveTop;
  if (hasRoomAbove) {
    preferredTop = aboveTop;
  } else if (hasRoomBelow) {
    preferredTop = belowTop;
  }

  return {
    top: clamp(preferredTop, FLOATING_EMOJI_PICKER_GAP, maxTop),
    left: clamp(anchorRect.right - FLOATING_EMOJI_PICKER_WIDTH, FLOATING_EMOJI_PICKER_GAP, maxLeft),
  };
}

function buildCustomEmojiIndex(
  entries: EffectiveEmoticonEntry[],
  clientId?: string,
): {
  categories: EmojiMartCustomCategory[];
  byCustomId: Map<string, IndexedCustomEmoji>;
} {
  const categoriesByKey = new Map<string, EmojiMartCustomCategory>();
  const byCustomId = new Map<string, IndexedCustomEmoji>();

  for (const entry of entries) {
    const src = scopedEmoticonUrl(clientId, selectPreferredEmoticonUrl(entry.emoticon));
    if (!src) continue;
    const packKey = [
      entry.source,
      entry.sourceRoomId ?? "",
      entry.pack.id,
      entry.pack.state_key,
      entry.pack.name,
    ].join("\u0000");
    const safeId = packKey.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
    let category = categoriesByKey.get(packKey);
    if (!category) {
      let fallbackName = "Account";
      if (entry.source === "room") {
        fallbackName = "Room";
      } else if (entry.source === "space") {
        fallbackName = "Space";
      }
      category = {
        id: `pack-${safeId}-${categoriesByKey.size}`,
        name: entry.pack.name.trim() || fallbackName,
        emojis: [],
      };
      categoriesByKey.set(packKey, category);
    }

    const primaryCustomId = `${ROOM_EMOJI_PREFIX}${entry.emoticon.shortcode}`;
    let customId = primaryCustomId;
    if (byCustomId.has(customId)) {
      const baseCustomId = `${ROOM_EMOJI_PREFIX}pack-${safeId}-${category.emojis.length}-${entry.emoticon.shortcode}`;
      customId = baseCustomId;
      let suffix = 1;
      while (byCustomId.has(customId)) {
        customId = `${baseCustomId}-${suffix}`;
        suffix += 1;
      }
    }
    category.emojis.push({
      id: customId,
      name: entry.emoticon.display_name?.trim() || entry.emoticon.shortcode,
      keywords: [entry.emoticon.shortcode, entry.pack.name, entry.emoticon.body ?? ""].filter(Boolean),
      skins: [{ src }],
    });
    byCustomId.set(customId, {
      entry,
      previewUrl: src,
      mxcUrl: selectPortableEmoticonMxcUrl(entry.emoticon),
    });
  }

  return {
    categories: [...categoriesByKey.values()],
    byCustomId,
  };
}

function resolveSelection(
  selection: EmojiMartSelection,
  byCustomId: ReadonlyMap<string, IndexedCustomEmoji>,
): EmojiPickerSelection | null {
  if (selection.native) {
    return {
      kind: "native",
      value: selection.native,
    };
  }
  if (selection.id?.startsWith(ROOM_EMOJI_PREFIX)) {
    const indexed = byCustomId.get(selection.id) ?? null;
    const shortcode = indexed?.entry.emoticon.shortcode ?? selection.id.slice(ROOM_EMOJI_PREFIX.length);
    return {
      kind: "custom",
      value: `:${shortcode}:`,
      shortcode,
      entry: indexed?.entry ?? null,
      previewUrl: indexed?.previewUrl ?? null,
      mxcUrl: indexed?.mxcUrl ?? null,
    };
  }
  return null;
}

export function EmojiPicker({
  clientId,
  entries,
  onSelect,
  className,
}: EmojiPickerProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const pickerTheme = useResolvedThemePolarity();
  const { categories, byCustomId } = useMemo(
    () => buildCustomEmojiIndex(entries, clientId),
    [entries, clientId],
  );

  // Stop wheel/touchmove bubbling past the shadow-DOM picker so Radix RemoveScroll
  // (when hosted in a modal dialog/popover) does not cancel scrolling inside emoji-mart.
  useEffect(() => {
    const node = rootRef.current;
    if (!node) return;
    const stopScrollPropagation = (event: Event) => {
      event.stopPropagation();
    };
    node.addEventListener("wheel", stopScrollPropagation, { passive: true });
    node.addEventListener("touchmove", stopScrollPropagation, { passive: true });
    return () => {
      node.removeEventListener("wheel", stopScrollPropagation);
      node.removeEventListener("touchmove", stopScrollPropagation);
    };
  }, []);

  return (
    <div
      ref={rootRef}
      className={cn(
        "overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-2xl",
        className,
      )}
      data-emoji-picker-root
    >
      <Picker
        data={data}
        set="native"
        locale="en"
        custom={categories}
        theme={pickerTheme}
        previewPosition="none"
        navPosition="bottom"
        searchPosition="sticky"
        skinTonePosition="none"
        maxFrequentRows={EMOJI_PICKER_MAX_FREQUENT_ROWS}
        perLine={EMOJI_PICKER_PER_LINE}
        emojiButtonRadius="0.75rem"
        emojiButtonSize={40}
        emojiSize={22}
        onEmojiSelect={(selection: EmojiMartSelection) => {
          const resolved = resolveSelection(selection, byCustomId);
          if (resolved) {
            notifyEmojiMartFrequentChanged();
            onSelect(resolved.value, resolved);
          }
        }}
      />
    </div>
  );
}

export function FloatingEmojiPickerPopover({
  open,
  onOpenChange,
  trigger,
  modal = true,
  side = "top",
  align = "start",
  sideOffset = 8,
  collisionPadding = 8,
  contentClassName,
  clientId,
  entries,
  onSelect,
}: FloatingEmojiPickerPopoverProps) {
  return (
    <Popover modal={modal} open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        side={side}
        align={align}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        sticky="always"
        className={cn(
          "z-[60] w-auto rounded-2xl border-0 bg-transparent p-0 shadow-none",
          contentClassName,
        )}
      >
        <EmojiPicker
          clientId={clientId}
          entries={entries}
          onSelect={onSelect}
        />
      </PopoverContent>
    </Popover>
  );
}
