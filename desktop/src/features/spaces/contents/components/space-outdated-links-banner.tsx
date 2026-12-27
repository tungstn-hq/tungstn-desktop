import { AlertCircle, Loader2, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { OutdatedSpaceChild } from "../model/space-room-upgrades";

export function SpaceOutdatedLinksBanner({
  outdatedChildren,
  onUpdateOutdatedLinks,
}: {
  outdatedChildren: readonly OutdatedSpaceChild[];
  onUpdateOutdatedLinks?: (
    targets: readonly OutdatedSpaceChild[],
  ) => Promise<Map<string, string>>;
}) {
  const { t } = useTranslation();
  const [updating, setUpdating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const outdatedCount = outdatedChildren.length;
  if (outdatedCount === 0) {
    return null;
  }

  const updatableChildren = outdatedChildren.filter(
    (entry) => entry.replacement.canUpdateLink,
  );
  const updatableCount = updatableChildren.length;
  const unjoinedCount = outdatedCount - updatableCount;

  const handleUpdate = async () => {
    if (!onUpdateOutdatedLinks || updating || updatableCount === 0) {
      return;
    }
    setUpdating(true);
    setError(null);
    try {
      const failures = await onUpdateOutdatedLinks(updatableChildren);
      if (failures.size > 0) {
        setError(
          [...failures.values()][0]
            ?? t("spaces.contents.outdatedLinks.updateFailed", {
              defaultValue: "Couldn't update all outdated space links.",
            }),
        );
      }
    } catch (updateError) {
      setError(
        updateError instanceof Error ? updateError.message : String(updateError),
      );
    } finally {
      setUpdating(false);
    }
  };

  let description: string;
  if (updatableCount === 0) {
    description = t("spaces.contents.outdatedLinks.joinFirst", {
      count: outdatedCount,
      defaultValue_one:
        "Join the replacement first to update this space link for new members.",
      defaultValue_other:
        "Join the replacements first to update these space links for new members.",
    });
  } else if (unjoinedCount > 0) {
    description = t("spaces.contents.outdatedLinks.partialDescription", {
      count: updatableCount,
      defaultValue_one:
        "New members still see the old room until updated. {{count}} link can be updated now.",
      defaultValue_other:
        "New members still see the old rooms until updated. {{count}} links can be updated now.",
    });
  } else {
    description = t("spaces.contents.outdatedLinks.description", {
      count: outdatedCount,
      defaultValue_one:
        "New members will still see the old room until you update this space link.",
      defaultValue_other:
        "New members will still see the old rooms until you update these space links.",
    });
  }

  let actionLabel: string;
  if (updating) {
    actionLabel = t("spaces.contents.outdatedLinks.updating", {
      defaultValue: "Updating…",
    });
  } else if (unjoinedCount > 0) {
    actionLabel = t("spaces.contents.outdatedLinks.updateAvailable", {
      defaultValue: "Update available",
    });
  } else {
    actionLabel = t("spaces.contents.outdatedLinks.updateAction", {
      count: updatableCount,
      defaultValue_one: "Update link",
      defaultValue_other: "Update links",
    });
  }

  const actionIcon = updating
    ? (
        <Loader2
          aria-hidden="true"
          className="mr-1.5 h-3.5 w-3.5 animate-spin motion-reduce:animate-none"
        />
      )
    : <RefreshCw aria-hidden="true" className="mr-1.5 h-3.5 w-3.5" />;

  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-3 border-b border-warning/25 bg-warning/10 px-5 py-2.5 text-xs"
    >
      <div className="flex min-w-0 items-start gap-2 text-foreground">
        <AlertCircle
          aria-hidden="true"
          className="mt-0.5 h-4 w-4 shrink-0 text-warning"
        />
        <div className="min-w-0">
          <p className="font-medium">
            {t("spaces.contents.outdatedLinks.title", {
              count: outdatedCount,
              defaultValue_one:
                "{{count}} link in this space points to an upgraded room.",
              defaultValue_other:
                "{{count}} links in this space point to upgraded rooms.",
            })}
          </p>
          <p className="mt-0.5 text-muted-foreground">{description}</p>
          {error ? (
            <p className="mt-1 text-destructive" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </div>
      {updatableCount > 0 && onUpdateOutdatedLinks ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 shrink-0 px-2.5 text-xs"
          disabled={updating}
          onClick={() => {
            void handleUpdate();
          }}
        >
          {actionIcon}
          {actionLabel}
        </Button>
      ) : null}
    </div>
  );
}
