import { scopedMediaUrl } from "@/shared/media-thumbnail-cache-url";
import { Hash, Slash } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { AutocompleteOption } from "./hooks/use-composer-autocomplete";
import { optionKey } from "./hooks/use-composer-autocomplete";

interface ComposerAutocompleteListProps {
  clientId?: string;
  options: AutocompleteOption[];
  emoticonMap: ReadonlyMap<string, string>;
  onApply: (option: AutocompleteOption) => void;
}

function optionIcon(option: AutocompleteOption) {
  if (option.kind === "command") return <Slash className="size-3 text-muted-foreground" aria-hidden="true" />;
  if (option.kind === "mention") return <Hash className="size-3 text-muted-foreground" aria-hidden="true" />;
  return null;
}

function renderOptionMedia(
  option: AutocompleteOption,
  emoticonMap: ReadonlyMap<string, string>,
  clientId?: string,
) {
  if (option.kind === "emoji" && !option.native) {
    const emojiUrl = emoticonMap.get(option.label);

    if (emojiUrl) {
      return (
        <img
          src={emojiUrl}
          alt={option.label}
          className="h-5 w-5 rounded object-contain"
        />
      );
    }
  }

  if (option.native) {
    return (
      <span className="flex h-5 w-5 items-center justify-center text-base leading-none">
        {option.native}
      </span>
    );
  }

  if (option.icon) {
    return (
      <img
        src={scopedMediaUrl(clientId, option.icon)}
        alt={option.label}
        className="h-5 w-5 rounded-full object-cover"
      />
    );
  }

  return (
    <span className="flex h-5 w-5 items-center justify-center">
      {optionIcon(option)}
    </span>
  );
}

export function ComposerAutocompleteList({
  clientId,
  options,
  emoticonMap,
  onApply,
}: ComposerAutocompleteListProps) {
  return (
    <div className="composer-autocomplete-enter absolute bottom-full left-0 z-30 mb-2 w-full overflow-hidden rounded-xl border border-border bg-card shadow-xl">
      <div className="max-h-64 overflow-y-auto p-1">
        {options.map((option) => {
          return (
            <Button
              key={optionKey(option)}
              data-composer-autocomplete-option
              type="button"
              variant="ghost"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onApply(option)}
              className="h-auto w-full justify-start gap-3 rounded-lg px-3 py-2 text-left text-sm focus-visible:bg-accent focus-visible:text-foreground"
            >
              {renderOptionMedia(option, emoticonMap, clientId)}
              <span className="flex min-w-0 flex-1 items-baseline gap-2">
                <span className="shrink-0 truncate font-medium text-foreground">
                  {option.kind === "emoji" ? `:${option.label}:` : option.label}
                </span>
                {option.description && (
                  <span
                    className="min-w-0 truncate text-xs text-muted-foreground"
                    data-composer-autocomplete-description
                  >
                    {option.description}
                  </span>
                )}
              </span>
              {option.meta && (
                <span className="shrink-0 truncate text-xs text-muted-foreground">
                  {option.meta}
                </span>
              )}
            </Button>
          );
        })}
      </div>
    </div>
  );
}
