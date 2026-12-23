export type FullGifPickerContentState =
  | "disabled-stickers"
  | "disabled-gifs"
  | "empty-stickers"
  | "search-prompt"
  | "loading"
  | "error"
  | "empty-gifs"
  | "results";

export type CompactGifPickerContentState =
  | "disabled"
  | "search-prompt"
  | "loading"
  | "error"
  | "empty"
  | "results";

export function fullGifPickerContentState({
  enabled,
  isStickerTab,
  query,
  isSearching,
  hasPendingInitialResults,
  errorMessage,
  resultCount,
}: {
  enabled: boolean;
  isStickerTab: boolean;
  query: string;
  isSearching: boolean;
  hasPendingInitialResults: boolean;
  errorMessage: string | null;
  resultCount: number;
}): FullGifPickerContentState {
  if (!enabled) return isStickerTab ? "disabled-stickers" : "disabled-gifs";
  if (isStickerTab && resultCount === 0) return "empty-stickers";
  if (!isStickerTab && !query.trim()) return "search-prompt";
  if (!isStickerTab && isSearching && hasPendingInitialResults) return "loading";
  if (!isStickerTab && errorMessage) return "error";
  if (resultCount === 0) return "empty-gifs";
  return "results";
}

export function compactGifPickerContentState({
  enabled,
  trimmedQuery,
  isSearching,
  hasPendingInitialResults,
  errorMessage,
  resultCount,
}: {
  enabled: boolean;
  trimmedQuery: string;
  isSearching: boolean;
  hasPendingInitialResults: boolean;
  errorMessage: string | null;
  resultCount: number;
}): CompactGifPickerContentState {
  if (!enabled) return "disabled";
  if (!trimmedQuery) return "search-prompt";
  if (isSearching && hasPendingInitialResults) return "loading";
  if (errorMessage) return "error";
  if (resultCount === 0) return "empty";
  return "results";
}
