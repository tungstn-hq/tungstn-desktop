import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, ExternalLink, Search } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { openExternalUrl } from "@/core/platform/external";
import {
  listBundledLicenses,
  readBundledLicense,
  type BundledLicenseCategory,
  type BundledLicenseDocument,
  type BundledLicenseEntry,
} from "@/core/platform/licenses";

const CATEGORY_ORDER: readonly BundledLicenseCategory[] = [
  "tungstn",
  "third-party",
  "native-media",
  "audio",
  "url-tracking",
  "fonts",
  "npm",
  "cargo",
  "runtime",
];

const COLLAPSIBLE_TRANSITIVE_CATEGORIES = new Set<BundledLicenseCategory>(["npm", "cargo"]);

type ListLoadState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; entries: BundledLicenseEntry[] }
  | { status: "unavailable" }
  | { status: "error"; message: string };

type DocumentLoadState =
  | { status: "loading" }
  | { status: "ready"; document: BundledLicenseDocument }
  | { status: "unavailable" }
  | { status: "error"; message: string };

export interface AboutLicenseNoticesDialogProps {
  appLicense: string;
  licenseUrl: string;
  onOpenReleases: () => void;
  children: ReactNode;
}

export function AboutLicenseNoticesDialog({
  appLicense,
  licenseUrl,
  onOpenReleases,
  children,
}: AboutLicenseNoticesDialogProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [listState, setListState] = useState<ListLoadState>({ status: "idle" });
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedTransitiveCategories, setExpandedTransitiveCategories] = useState<
    ReadonlySet<BundledLicenseCategory>
  >(() => new Set());
  const [documentsById, setDocumentsById] = useState<Record<string, DocumentLoadState>>({});
  const listRequestIdRef = useRef(0);
  const loadedOnceRef = useRef(false);

  const loadList = useCallback(async () => {
    const requestId = listRequestIdRef.current + 1;
    listRequestIdRef.current = requestId;
    setListState({ status: "loading" });
    const result = await listBundledLicenses();
    if (listRequestIdRef.current !== requestId) return;
    if (result.status === "ready") {
      loadedOnceRef.current = true;
      setListState({ status: "ready", entries: result.entries });
      return;
    }
    if (result.status === "unavailable") {
      loadedOnceRef.current = true;
      setListState({ status: "unavailable" });
      return;
    }
    setListState({ status: "error", message: result.message });
  }, []);

  useEffect(() => {
    if (!open || loadedOnceRef.current) return;
    void loadList();
    return () => {
      listRequestIdRef.current += 1;
    };
  }, [loadList, open]);

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      setSearchQuery("");
      setExpandedIds(new Set());
      setExpandedTransitiveCategories(new Set());
    }
  };

  const loadDocument = useCallback(async (id: string) => {
    setDocumentsById((current) => ({ ...current, [id]: { status: "loading" } }));
    const result = await readBundledLicense(id);
    setDocumentsById((current) => {
      if (result.status === "ready") {
        return { ...current, [id]: { status: "ready", document: result.document } };
      }
      if (result.status === "unavailable") {
        return { ...current, [id]: { status: "unavailable" } };
      }
      return { ...current, [id]: { status: "error", message: result.message } };
    });
  }, []);

  const handleToggleNotice = (entry: BundledLicenseEntry, nextOpen: boolean) => {
    setExpandedIds((current) => {
      const updated = new Set(current);
      if (nextOpen) updated.add(entry.id);
      else updated.delete(entry.id);
      return updated;
    });

    if (!nextOpen || !entry.available) return;
    const existing = documentsById[entry.id];
    if (existing?.status === "ready" || existing?.status === "loading") return;
    void loadDocument(entry.id);
  };

  const handleToggleTransitiveCategory = (category: BundledLicenseCategory) => {
    setExpandedTransitiveCategories((current) => {
      const updated = new Set(current);
      if (updated.has(category)) updated.delete(category);
      else updated.add(category);
      return updated;
    });
  };

  const categoryLabels = useMemo<Record<BundledLicenseCategory, string>>(
    () => ({
      tungstn: t("settings.about.licenses.categories.tungstn", { defaultValue: "Tungstn" }),
      "third-party": t("settings.about.licenses.categories.thirdParty", { defaultValue: "Third-Party Libraries & Notices" }),
      "native-media": t("settings.about.licenses.categories.nativeMedia", { defaultValue: "Native Media & Video Libraries" }),
      audio: t("settings.about.licenses.categories.audio", { defaultValue: "Audio & Tracker Playback" }),
      "url-tracking": t("settings.about.licenses.categories.urlTracking", { defaultValue: "URL Tracking Cleanup" }),
      fonts: t("settings.about.licenses.categories.fonts", { defaultValue: "Username Fonts (SIL OFL 1.1)" }),
      npm: t("settings.about.licenses.categories.npm", { defaultValue: "Desktop npm Dependencies" }),
      cargo: t("settings.about.licenses.categories.cargo", { defaultValue: "Rust Workspace Dependencies" }),
      runtime: t("settings.about.licenses.categories.runtime", { defaultValue: "Electron & Chromium Runtime" }),
    }),
    [t],
  );

  const allEntries = listState.status === "ready" ? listState.entries : [];
  const hasSearchQuery = searchQuery.trim().length > 0;

  const filteredEntries = useMemo(() => {
    const terms = searchQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return allEntries;
    return allEntries.filter((entry) => {
      const haystack = [
        entry.title,
        entry.version ?? "",
        entry.category,
        categoryLabels[entry.category],
        entry.license,
        entry.path,
        entry.summary,
        entry.repository ?? "",
      ]
        .join(" ")
        .toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }, [allEntries, categoryLabels, searchQuery]);

  const groupedEntries = useMemo(() => {
    const byCategory = new Map<BundledLicenseCategory, BundledLicenseEntry[]>();
    for (const entry of filteredEntries) {
      const list = byCategory.get(entry.category);
      if (list) list.push(entry);
      else byCategory.set(entry.category, [entry]);
    }
    return CATEGORY_ORDER
      .map((category) => ({ category, entries: byCategory.get(category) ?? [] }))
      .filter((group) => group.entries.length > 0);
  }, [filteredEntries]);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className="flex max-h-[85vh] w-[calc(100vw-2rem)] max-w-3xl flex-col gap-0 overflow-hidden p-0">
        <div className="shrink-0 border-b border-border/70 px-6 pb-4 pt-6">
          <DialogHeader className="mb-0 pr-8">
            <DialogTitle>
              {t("settings.about.licenses.dialogTitle", { defaultValue: "License & Notices" })}
            </DialogTitle>
            <DialogDescription>
              {t("settings.about.licenses.dialogDescription", {
                defaultValue: "Tungstn Desktop licensing terms and offline open-source acknowledgements.",
              })}
            </DialogDescription>
          </DialogHeader>
        </div>

        <div className="shrink-0 border-b border-border/70 bg-muted/20 px-6 py-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary" className="font-mono text-xs">
              {appLicense}
            </Badge>
            <span className="text-xs font-medium text-foreground">
              {t("settings.about.licenses.summaryHeading", {
                defaultValue: "Combined desktop license",
              })}
            </span>
          </div>
          <p className="mt-2 text-xs leading-5 text-muted-foreground">
            {t("settings.about.licenses.summaryBody", {
              defaultValue: "Tungstn Desktop is distributed under GPL-3.0-only with corresponding source provided alongside packaged releases. Tungstn is intended to remain free of charge; this project commitment does not restrict rights granted under the GPL.",
            })}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => openExternalUrl(licenseUrl)}
            >
              <span>
                {t("settings.about.licenses.openLicensingMd", {
                  defaultValue: "View LICENSING.md on GitHub",
                })}
              </span>
              <ExternalLink aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground" />
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onOpenReleases}
            >
              <span>
                {t("settings.about.licenses.openReleaseSources", {
                  defaultValue: "Release Source Archives",
                })}
              </span>
              <ExternalLink aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground" />
            </Button>
          </div>
        </div>

        <div className="shrink-0 border-b border-border/70 px-6 py-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative min-w-0 flex-1">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder={t("settings.about.licenses.searchPlaceholder", {
                  defaultValue: "Filter bundled notices by name, version, license, or path…",
                })}
                aria-label={t("settings.about.licenses.searchLabel", {
                  defaultValue: "Filter bundled notices",
                })}
                className="pl-9"
              />
            </div>
            {listState.status === "ready" && (
              <span className="shrink-0 text-xs text-muted-foreground">
                {t("settings.about.licenses.noticeCount", {
                  defaultValue: "{{shown}} of {{total}} notices",
                  shown: filteredEntries.length,
                  total: allEntries.length,
                })}
              </span>
            )}
          </div>
        </div>

        <ScrollArea className="min-h-0 flex-1 px-6 py-4">
          <NoticesListBody
            listState={listState}
            groupedEntries={groupedEntries}
            categoryLabels={categoryLabels}
            expandedIds={expandedIds}
            expandedTransitiveCategories={expandedTransitiveCategories}
            hasSearchQuery={hasSearchQuery}
            documentsById={documentsById}
            searchQuery={searchQuery}
            onClearSearch={() => setSearchQuery("")}
            onRetryList={() => { void loadList(); }}
            onToggleNotice={handleToggleNotice}
            onToggleTransitiveCategory={handleToggleTransitiveCategory}
            onRetryDocument={(id) => { void loadDocument(id); }}
          />
        </ScrollArea>

        <DialogFooter variant="separated" className="shrink-0">
          <DialogClose asChild>
            <Button type="button" variant="outline">
              {t("common.actions.close", { defaultValue: "Close" })}
            </Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface NoticesListBodyProps {
  listState: ListLoadState;
  groupedEntries: Array<{ category: BundledLicenseCategory; entries: BundledLicenseEntry[] }>;
  categoryLabels: Record<BundledLicenseCategory, string>;
  expandedIds: ReadonlySet<string>;
  expandedTransitiveCategories: ReadonlySet<BundledLicenseCategory>;
  hasSearchQuery: boolean;
  documentsById: Record<string, DocumentLoadState>;
  searchQuery: string;
  onClearSearch: () => void;
  onRetryList: () => void;
  onToggleNotice: (entry: BundledLicenseEntry, nextOpen: boolean) => void;
  onToggleTransitiveCategory: (category: BundledLicenseCategory) => void;
  onRetryDocument: (id: string) => void;
}

function NoticesListBody({
  listState,
  groupedEntries,
  categoryLabels,
  expandedIds,
  expandedTransitiveCategories,
  hasSearchQuery,
  documentsById,
  searchQuery,
  onClearSearch,
  onRetryList,
  onToggleNotice,
  onToggleTransitiveCategory,
  onRetryDocument,
}: NoticesListBodyProps) {
  const { t } = useTranslation();

  if (listState.status === "idle" || listState.status === "loading") {
    return (
      <p role="status" className="py-8 text-center text-sm text-muted-foreground">
        {t("settings.about.licenses.loadingList", {
          defaultValue: "Loading bundled license notices…",
        })}
      </p>
    );
  }

  if (listState.status === "unavailable") {
    return (
      <div className="rounded-lg border border-border/70 bg-muted/20 p-4 text-sm text-muted-foreground">
        {t("settings.about.licenses.unavailableList", {
          defaultValue: "Bundled offline license texts are only available inside the desktop application. Use the GitHub links above to view LICENSING.md and release source archives.",
        })}
      </div>
    );
  }

  if (listState.status === "error") {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-foreground"
      >
        <span>
          {t("settings.about.licenses.loadListError", {
            defaultValue: "Could not load bundled notices: {{message}}",
            message: listState.message,
          })}
        </span>
        <Button type="button" variant="outline" size="sm" onClick={onRetryList}>
          {t("common.actions.retry", { defaultValue: "Retry" })}
        </Button>
      </div>
    );
  }

  if (groupedEntries.length === 0) {
    return (
      <div className="flex flex-col items-center gap-3 py-8 text-center">
        <p className="text-sm text-muted-foreground">
          {t("settings.about.licenses.noMatches", {
            defaultValue: "No bundled notices match “{{query}}”.",
            query: searchQuery.trim(),
          })}
        </p>
        {searchQuery.trim().length > 0 && (
          <Button type="button" variant="outline" size="sm" onClick={onClearSearch}>
            {t("settings.about.licenses.clearFilter", { defaultValue: "Clear filter" })}
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {groupedEntries.map((group) => {
        const supportsTransitiveCollapse =
          !hasSearchQuery && COLLAPSIBLE_TRANSITIVE_CATEGORIES.has(group.category);
        const transitiveCount = supportsTransitiveCollapse
          ? group.entries.filter((entry) => entry.direct === false).length
          : 0;
        const showingTransitive = expandedTransitiveCategories.has(group.category);
        const visibleEntries =
          supportsTransitiveCollapse && transitiveCount > 0 && !showingTransitive
            ? group.entries.filter((entry) => entry.direct !== false)
            : group.entries;

        return (
          <section key={group.category} className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {categoryLabels[group.category]}
                <span className="ml-1.5 font-normal normal-case">
                  ({group.entries.length})
                </span>
              </h4>
              {supportsTransitiveCollapse && transitiveCount > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => onToggleTransitiveCategory(group.category)}
                >
                  {showingTransitive
                    ? t("settings.about.licenses.hideTransitive", {
                      defaultValue: "Show direct only",
                    })
                    : t("settings.about.licenses.showTransitive", {
                      defaultValue: "Show {{count}} transitive",
                      count: transitiveCount,
                    })}
                </Button>
              )}
            </div>
            <div className="space-y-2">
              {visibleEntries.map((entry) => (
                <NoticeCollapsibleItem
                  key={entry.id}
                  entry={entry}
                  open={expandedIds.has(entry.id)}
                  docState={documentsById[entry.id]}
                  onOpenChange={(nextOpen) => onToggleNotice(entry, nextOpen)}
                  onRetry={() => onRetryDocument(entry.id)}
                />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

interface NoticeCollapsibleItemProps {
  entry: BundledLicenseEntry;
  open: boolean;
  docState: DocumentLoadState | undefined;
  onOpenChange: (nextOpen: boolean) => void;
  onRetry: () => void;
}

function NoticeCollapsibleItem({
  entry,
  open,
  docState,
  onOpenChange,
  onRetry,
}: NoticeCollapsibleItemProps) {
  return (
    <Collapsible
      open={open}
      onOpenChange={onOpenChange}
      className="overflow-hidden rounded-lg border border-border/70 bg-card"
    >
      <CollapsibleTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="inline"
          className="flex w-full min-w-0 items-start justify-between gap-3 rounded-none px-3.5 py-3 text-left whitespace-normal"
        >
          <span className="flex min-w-0 flex-1 items-start gap-2.5">
            {open ? (
              <ChevronDown aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
            ) : (
              <ChevronRight aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
            )}
            <span className="min-w-0 flex-1 space-y-0.5">
              <span className="block break-words text-sm font-medium leading-5 text-foreground">
                {entry.title}
                {entry.version && (
                  <span className="ml-1.5 font-mono text-xs font-normal text-muted-foreground">
                    {entry.version}
                  </span>
                )}
              </span>
              <span className="block break-all font-mono text-[11px] text-muted-foreground">
                {entry.path}
              </span>
              <span className="block break-words text-xs leading-5 text-muted-foreground">
                {entry.summary}
              </span>
            </span>
          </span>
          <Badge variant="outline" className="mt-0.5 shrink-0 font-mono text-[11px]">
            {entry.license}
          </Badge>
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t border-border/60 bg-muted/20 px-3.5 py-3">
        <NoticeDocumentBody entry={entry} docState={docState} onRetry={onRetry} />
      </CollapsibleContent>
    </Collapsible>
  );
}

interface NoticeDocumentBodyProps {
  entry: BundledLicenseEntry;
  docState: DocumentLoadState | undefined;
  onRetry: () => void;
}

function NoticeDocumentBody({ entry, docState, onRetry }: NoticeDocumentBodyProps) {
  const { t } = useTranslation();

  if (!entry.available || docState?.status === "unavailable") {
    return (
      <p className="text-xs text-muted-foreground">
        {t("settings.about.licenses.noticeUnavailable", {
          defaultValue: "This notice file is not bundled in the current build.",
        })}
      </p>
    );
  }

  if (!docState || docState.status === "loading") {
    return (
      <p role="status" className="text-xs text-muted-foreground">
        {t("settings.about.licenses.loadingNotice", {
          defaultValue: "Loading notice text…",
        })}
      </p>
    );
  }

  if (docState.status === "error") {
    return (
      <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-xs text-foreground">
        <span>
          {t("settings.about.licenses.loadNoticeError", {
            defaultValue: "Could not read this notice: {{message}}",
            message: docState.message,
          })}
        </span>
        <Button type="button" variant="outline" size="xs" onClick={onRetry}>
          {t("common.actions.retry", { defaultValue: "Retry" })}
        </Button>
      </div>
    );
  }

  const repositoryUrl = docState.document.repository;

  return (
    <div className="space-y-2">
      {docState.document.truncated && (
        <p className="text-xs text-muted-foreground">
          {t("settings.about.licenses.truncatedSummary", {
            defaultValue: "Showing a bounded plain-text summary. The full bundled notice file ships with this desktop package.",
          })}
        </p>
      )}
      {repositoryUrl && (
        <div>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => openExternalUrl(repositoryUrl)}
          >
            <span>
              {t("settings.about.licenses.openRepository", {
                defaultValue: "Open upstream repository",
              })}
            </span>
            <ExternalLink aria-hidden="true" className="h-3 w-3 text-muted-foreground" />
          </Button>
        </div>
      )}
      <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/60 bg-background/80 p-3 font-mono text-xs leading-relaxed text-foreground">
        {docState.document.content}
      </pre>
    </div>
  );
}
