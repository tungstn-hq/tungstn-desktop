import { AlertCircle, Loader2, RefreshCw } from "lucide-react";
import { forwardRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { VisibleSpaceBranchStatusRow } from "../model/visible-space-rows";

export const SpaceBranchStatus = forwardRef<
  HTMLDivElement,
  {
    row: VisibleSpaceBranchStatusRow;
    onLoadMore: (branchId: string) => void;
    onRetry: (branchId: string) => void;
  }
>(function SpaceBranchStatus({ row, onLoadMore, onRetry }, ref) {
  const { t } = useTranslation();
  const indentation = Math.max(0, row.level - 1) * 24;

  if (row.status === "loading" || row.status === "paginating") {
    return (
      <div
        ref={ref}
        className="flex h-12 items-center gap-2 px-5 text-sm text-muted-foreground"
        style={{ paddingLeft: 20 + indentation }}
        role="status"
      >
        <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
        {row.status === "loading"
          ? t("spaces.contents.branch.loading", {
              defaultValue: "Loading this space…",
            })
          : t("spaces.contents.branch.loadingMore", {
              defaultValue: "Loading more…",
            })}
      </div>
    );
  }

  if (row.status === "loadMore") {
    return (
      <div
        ref={ref}
        className="flex h-12 items-center px-5"
        style={{ paddingLeft: 20 + indentation }}
      >
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => onLoadMore(row.branchId)}
        >
          {t("spaces.contents.branch.loadMore", {
            defaultValue: "Load more",
          })}
        </Button>
      </div>
    );
  }

  return (
    <div
      ref={ref}
      className="flex min-h-14 items-center justify-between gap-3 px-5 py-2 text-sm"
      style={{ paddingLeft: 20 + indentation }}
      role="alert"
    >
      <div className="flex min-w-0 items-center gap-2 text-destructive">
        <AlertCircle className="h-4 w-4 shrink-0" />
        <span className="truncate">
          {row.error?.message
            ?? t("spaces.contents.branch.error", {
              defaultValue: "This branch could not be loaded.",
            })}
        </span>
      </div>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="shrink-0"
        onClick={() => onRetry(row.branchId)}
      >
        <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
        {t("common.retry", { defaultValue: "Retry" })}
      </Button>
    </div>
  );
});
