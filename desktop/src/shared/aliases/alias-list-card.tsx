import { useEffect, useMemo, useState } from "react";
import { Check, Copy, Hash, Link2, Search, Star, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { RoomAddressEntry } from "./alias-validation";

const FILTER_THRESHOLD = 8;

interface AliasListCardProps {
  addresses: RoomAddressEntry[];
  canEdit: boolean;
  copiedAlias: string | null;
  isActing: boolean;
  isAdding: boolean;
  resetKey: string;
  onCopyAlias: (alias: string) => void;
  onRequestDelete: (entry: RoomAddressEntry) => void;
  onTogglePrimary: (entry: RoomAddressEntry) => void;
}

export function AliasListCard({
  addresses,
  canEdit,
  copiedAlias,
  isActing,
  isAdding,
  resetKey,
  onCopyAlias,
  onRequestDelete,
  onTogglePrimary,
}: AliasListCardProps) {
  const { t } = useTranslation();
  const [filterQuery, setFilterQuery] = useState("");

  useEffect(() => {
    setFilterQuery("");
  }, [resetKey]);

  const showFilter = addresses.length > FILTER_THRESHOLD;
  const filteredAddresses = useMemo(() => {
    const query = showFilter ? filterQuery.trim().toLowerCase() : "";
    if (!query) return addresses;
    return addresses.filter((entry) => entry.alias.toLowerCase().includes(query));
  }, [addresses, filterQuery, showFilter]);

  if (addresses.length === 0) {
    if (isAdding) return null;
    return (
      <div className="flex items-center gap-2.5 rounded-xl border border-border/70 bg-card px-5 py-4 text-sm text-muted-foreground">
        <Link2 className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span>
          {t("roomSettings.aliases.empty", {
            defaultValue: "No local aliases are published.",
          })}
        </span>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {showFilter && (
        <div className="relative max-w-xs">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            value={filterQuery}
            onChange={(event) => setFilterQuery(event.target.value)}
            aria-label={t("roomSettings.aliases.filterLabel", {
              defaultValue: "Filter addresses",
            })}
            placeholder={t("roomSettings.aliases.filterPlaceholder", {
              defaultValue: "Filter addresses…",
            })}
            className="h-8 pl-8 text-xs"
          />
        </div>
      )}

      {filteredAddresses.length === 0 && (
        <p className="py-2 text-xs text-muted-foreground">
          {t("roomSettings.aliases.noMatches", {
            defaultValue: "No addresses match that filter.",
          })}
        </p>
      )}

      {filteredAddresses.length > 0 && (
        <div
          className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border/70 bg-card"
          data-settings-group
        >
          {filteredAddresses.map((entry) => (
            <AliasRow
              key={entry.alias}
              entry={entry}
              canEdit={canEdit}
              isActing={isActing}
              isCopied={copiedAlias === entry.alias}
              onCopyAlias={onCopyAlias}
              onRequestDelete={onRequestDelete}
              onTogglePrimary={onTogglePrimary}
            />
          ))}
        </div>
      )}
    </div>
  );
}

interface AliasRowProps {
  entry: RoomAddressEntry;
  canEdit: boolean;
  isActing: boolean;
  isCopied: boolean;
  onCopyAlias: (alias: string) => void;
  onRequestDelete: (entry: RoomAddressEntry) => void;
  onTogglePrimary: (entry: RoomAddressEntry) => void;
}

function AliasRow({
  entry,
  canEdit,
  isActing,
  isCopied,
  onCopyAlias,
  onRequestDelete,
  onTogglePrimary,
}: AliasRowProps) {
  const { t } = useTranslation();

  const copyLabel = isCopied
    ? t("common.status.copied", { defaultValue: "Copied" })
    : t("roomSettings.aliases.copyAlias", {
      defaultValue: "Copy {{alias}}",
      alias: entry.alias,
    });
  const primaryTooltip = entry.isCanonical
    ? t("roomSettings.aliases.clearPrimaryTooltip", {
      defaultValue: "Clear primary address",
    })
    : t("roomSettings.aliases.setPrimaryTooltip", {
      defaultValue: "Set {{alias}} as primary address",
      alias: entry.alias,
    });
  const primaryLabel = entry.isCanonical
    ? t("roomSettings.aliases.badgePrimary", { defaultValue: "Primary" })
    : t("roomSettings.aliases.setPrimary", { defaultValue: "Set primary" });

  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 px-5 py-3.5">
      <div className="flex min-w-0 flex-1 basis-56 items-center gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-accent text-foreground">
          {entry.isCanonical ? (
            <Star className="h-4 w-4 fill-current text-warning" aria-hidden="true" />
          ) : (
            <Hash className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          )}
        </div>
        <div className="min-w-0 space-y-1">
          <SimpleTooltip content={copyLabel}>
            <Button
              type="button"
              variant="ghost"
              size="inline"
              aria-label={copyLabel}
              onClick={() => onCopyAlias(entry.alias)}
              className="group/copy inline-flex max-w-full items-center gap-1.5 rounded-[calc(var(--radius)-7px)] px-1 py-0.5 font-mono text-sm font-medium text-foreground hover:bg-accent/70"
            >
              <span className="truncate">{entry.alias}</span>
              {isCopied ? (
                <>
                  <Check className="h-3.5 w-3.5 shrink-0 text-success" aria-hidden="true" />
                  <span
                    aria-live="polite"
                    className="font-sans text-xs font-normal text-success"
                  >
                    {t("common.status.copied", { defaultValue: "Copied" })}
                  </span>
                </>
              ) : (
                <Copy
                  className="h-3.5 w-3.5 shrink-0 text-muted-foreground opacity-0 group-hover/copy:opacity-100 group-focus-visible/copy:opacity-100"
                  aria-hidden="true"
                />
              )}
            </Button>
          </SimpleTooltip>

          <div className="flex flex-wrap items-center gap-1.5">
            {entry.isCanonical && (
              <Badge variant="secondary" className="text-xs font-normal">
                {t("roomSettings.aliases.badgePrimary", { defaultValue: "Primary" })}
              </Badge>
            )}
            {entry.isLocal && (
              <Badge variant="outline" className="text-xs font-normal text-muted-foreground">
                {t("roomSettings.aliases.badgeLocal", { defaultValue: "Local" })}
              </Badge>
            )}
          </div>
        </div>
      </div>

      {canEdit && (
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <SimpleTooltip content={primaryTooltip}>
            <Button
              type="button"
              variant={entry.isCanonical ? "secondary" : "outline"}
              size="sm"
              aria-pressed={entry.isCanonical}
              disabled={isActing}
              onClick={() => onTogglePrimary(entry)}
            >
              <Star
                className={cn(
                  "h-3.5 w-3.5",
                  entry.isCanonical && "fill-current text-warning",
                )}
                aria-hidden="true"
              />
              {primaryLabel}
            </Button>
          </SimpleTooltip>

          {entry.isLocal && (
            <Button
              type="button"
              variant="destructive-ghost"
              size="icon-sm"
              disabled={isActing}
              aria-label={t("roomSettings.aliases.removeNamed", {
                defaultValue: "Remove {{alias}}",
                alias: entry.alias,
              })}
              onClick={() => onRequestDelete(entry)}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
