import { Check, Hash, MessageSquareText, Network } from "lucide-react";
import { useTranslation } from "react-i18next";
import { SearchField } from "@/components/search-field";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { ExistingEntry } from "../add-room-dialog.model";

function ExistingEntryRow({
  entry,
  clientId,
  disabled,
  isSelected,
  onSelect,
}: {
  entry: ExistingEntry;
  clientId: string;
  disabled: boolean;
  isSelected: boolean;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation();
  const isSpace = entry.kind === "Space";
  const kindLabel = isSpace
    ? t("roomList.kinds.space", { defaultValue: "Space" })
    : t("roomList.kinds.room", { defaultValue: "Room" });
  const KindIcon = isSpace ? Network : Hash;

  return (
    <Button
      type="button"
      variant="ghost"
      size="inline"
      role="option"
      aria-selected={isSelected}
      disabled={disabled}
      onClick={() => onSelect(entry.id)}
      className={cn(
        "w-full justify-start gap-3 rounded-none px-4 py-3 text-left whitespace-normal shadow-none",
        isSelected && "bg-primary/10 hover:bg-primary/15",
      )}
    >
      <Avatar
        src={entry.avatarUrl}
        fallback={entry.title}
        alt={entry.title}
        clientId={clientId}
        size="md"
        shape={isSpace ? "square" : "round"}
      />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <KindIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate text-sm font-medium text-foreground">
            {entry.title}
          </span>
        </div>
        <p className="mt-0.5 truncate text-xs text-muted-foreground">
          {entry.topic ?? entry.subtitle}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2.5">
        <span className="text-xs text-muted-foreground">{kindLabel}</span>
        <span
          aria-hidden="true"
          className={cn(
            "flex h-5 w-5 items-center justify-center rounded-full border",
            isSelected
              ? "border-primary bg-primary text-primary-foreground"
              : "border-border/80 bg-background",
          )}
        >
          {isSelected && <Check className="h-3 w-3" />}
        </span>
      </div>
    </Button>
  );
}

export function ExistingRoomView({
  activeSpaceName,
  clientId,
  hasEntries,
  filteredEntries,
  query,
  onQueryChange,
  selectedExistingId,
  autoFocusInput,
  isSubmitting,
  onSelect,
}: {
  activeSpaceName: string;
  clientId: string;
  hasEntries: boolean;
  filteredEntries: ExistingEntry[];
  query: string;
  onQueryChange: (value: string) => void;
  selectedExistingId: string | null;
  autoFocusInput: boolean;
  isSubmitting: boolean;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation();

  const description = (
    <p className="text-xs leading-relaxed text-muted-foreground">
      {t("roomList.addRoom.existing.description", {
        spaceName: activeSpaceName,
        defaultValue: "Add an existing room or subspace to {{spaceName}}.",
      })}
    </p>
  );

  if (!hasEntries) {
    return (
      <div className="space-y-4">
        {description}
        <div className="flex flex-col items-center justify-center py-10 text-center">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-muted/60 text-muted-foreground">
            <MessageSquareText aria-hidden="true" className="h-5 w-5" />
          </div>
          <p className="mt-3 max-w-xs text-sm text-muted-foreground">
            {t("roomList.addRoom.existing.empty", {
              defaultValue: "No eligible rooms or spaces found for this client.",
            })}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {description}

      <div className="space-y-3">
        <SearchField
          autoFocus={autoFocusInput}
          disabled={isSubmitting}
          showClear={Boolean(query) && !isSubmitting}
          value={query}
          onValueChange={onQueryChange}
          label={t("roomList.addRoom.existing.searchLabel", {
            defaultValue: "Filter rooms and spaces",
          })}
          placeholder={t("roomList.addRoom.existing.searchPlaceholder", {
            defaultValue: "Search rooms and spaces",
          })}
          clearLabel={t("roomList.search.clear", {
            defaultValue: "Clear room search",
          })}
          className="h-9 text-sm"
        />

        <div className="overflow-hidden rounded-xl border border-border/70 bg-background/40">
          {filteredEntries.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-muted-foreground">
              {t("roomList.search.noResults", { defaultValue: "No matching rooms." })}
            </p>
          ) : (
            <div
              role="listbox"
              aria-label={t("roomList.addRoom.existing.listLabel", {
                defaultValue: "Eligible rooms and spaces",
              })}
              className="max-h-72 divide-y divide-border/55 overflow-y-auto"
            >
              {filteredEntries.map((entry) => (
                <ExistingEntryRow
                  key={entry.id}
                  entry={entry}
                  clientId={clientId}
                  disabled={isSubmitting}
                  isSelected={selectedExistingId === entry.id}
                  onSelect={onSelect}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
