import { scopedMediaUrl } from "@/shared/media-thumbnail-cache-url";
import type { ReactNode, Ref } from "react";
import { ArrowRight, Check, History, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import type { SpaceSummary } from "@/core/types";
import { cn } from "@/lib/utils";
import { SPACE_BANNER_ASPECT_CLASS } from "@/shared/space-banner";

type CountLabel = (count: number) => string;

const SPACE_AVATAR_CLASS = "rounded-[36%] has-[[data-slot=avatar-fallback]]:backdrop-blur-xl";
const SPACE_AVATAR_FALLBACK_CLASS = "bg-background/60 text-foreground dark:bg-white/10";

export interface SpacePageMetrics {
  displayedRoomCount: number;
  displayedSpaceCount: number;
  spaceUnreadCount: number;
  roomCountLabel: CountLabel;
  spaceCountLabel: CountLabel;
  unreadCountLabel: CountLabel;
}

export function SpacePageBackground({
  clientId,
  bannerUrl,
  heroColor,
}: {
  clientId: string;
  bannerUrl: string | null;
  heroColor: string;
}) {
  const src = scopedMediaUrl(clientId, bannerUrl);
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden">
      {src ? (
        <img
          src={src}
          alt=""
          aria-hidden
          className="h-full w-full scale-110 object-cover blur-3xl opacity-20"
        />
      ) : (
        <div
          className="h-full w-full opacity-10"
          style={{
            background: `linear-gradient(140deg, ${heroColor} 0%, color-mix(in srgb, ${heroColor} 45%, black) 100%)`,
          }}
        />
      )}
    </div>
  );
}

export function SpaceStickyHeader({
  space,
  heroVisible,
  metrics,
  actions,
}: {
  space: SpaceSummary;
  heroVisible: boolean;
  metrics: SpacePageMetrics;
  actions: ReactNode;
}) {
  const { t } = useTranslation();
  const {
    displayedRoomCount,
    displayedSpaceCount,
    spaceUnreadCount,
    roomCountLabel,
    spaceCountLabel,
    unreadCountLabel,
  } = metrics;
  return (
    <div
      className={cn(
        "grid transition-[grid-template-rows] duration-200",
        heroVisible ? "grid-rows-[0fr]" : "grid-rows-[1fr]",
      )}
    >
      <div className="overflow-hidden">
        <header className="flex items-center justify-between gap-4 border-b border-border bg-background/95 px-8 py-3 backdrop-blur-sm">
          <div className="flex min-w-0 items-center gap-3">
            <Avatar
              key={space.avatar_url ?? "fallback"}
              src={space.avatar_url}
              alt={space.display_name}
              fallback={space.display_name}
              fallbackClassName={SPACE_AVATAR_FALLBACK_CLASS}
              clientId={space.client_id}
              size="md"
              shape="square"
              className={SPACE_AVATAR_CLASS}
            />
            <div className="min-w-0">
              <div className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">
                {t("spaces.labels.space", { defaultValue: "Space" })}
              </div>
              <h1
                className="truncate text-sm font-semibold text-foreground"
                title={space.display_name}
              >
                {space.display_name}
              </h1>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-4">
            <div className="flex gap-2 text-xs text-muted-foreground">
              <span>{roomCountLabel(displayedRoomCount)}</span>
              <span>·</span>
              <span>{spaceCountLabel(displayedSpaceCount)}</span>
              <span>·</span>
              <span>{unreadCountLabel(spaceUnreadCount)}</span>
            </div>
            {actions}
          </div>
        </header>
      </div>
    </div>
  );
}

export function SpaceHero({
  space,
  heroRef,
  heroColor,
  metrics,
  actions,
}: {
  space: SpaceSummary;
  heroRef: Ref<HTMLDivElement>;
  heroColor: string;
  metrics: SpacePageMetrics;
  actions: ReactNode;
}) {
  const { t } = useTranslation();
  const {
    displayedRoomCount,
    displayedSpaceCount,
    spaceUnreadCount,
    roomCountLabel,
    spaceCountLabel,
    unreadCountLabel,
  } = metrics;

  const src = scopedMediaUrl(space.client_id, space.banner_url);
  return (
    <div ref={heroRef}>
      <div
        className={cn(
          "relative overflow-hidden rounded-3xl shadow-2xl ring-1 ring-white/10",
          SPACE_BANNER_ASPECT_CLASS,
        )}
      >
        {src ? (
          <img
            src={src}
            alt={space.display_name}
            className="absolute inset-0 h-full w-full object-cover object-top"
          />
        ) : (
          <div
            className="absolute inset-0"
            style={{
              background: `linear-gradient(140deg, ${heroColor} 0%, color-mix(in srgb, ${heroColor} 45%, black) 100%)`,
            }}
          />
        )}
        <div className="absolute inset-0 bg-linear-to-t from-black/80 via-black/40 to-transparent" />
      </div>

      <div className="pb-4 px-6">
        <div className="relative z-10 -mt-14 flex flex-wrap items-end justify-between gap-4">
          <div className="flex min-w-0 max-w-full items-end gap-4">
            <Avatar
              key={space.avatar_url ?? "fallback"}
              src={space.avatar_url}
              alt={space.display_name}
              fallback={space.display_name}
              fallbackClassName={SPACE_AVATAR_FALLBACK_CLASS}
              clientId={space.client_id}
              size="6xl"
              shape="square"
              className={cn(SPACE_AVATAR_CLASS, "shadow-xl ring-2 ring-black/40")}
            />
            <div className="min-w-0 pb-4">
              <div className="text-xs font-semibold uppercase tracking-[0.18em] text-muted-foreground">
                {t("spaces.labels.space", { defaultValue: "Space" })}
              </div>
              <h1
                className="mt-2 truncate text-3xl leading-10 font-semibold text-foreground"
                title={space.display_name}
              >
                {space.display_name}
              </h1>
            </div>
          </div>

          {actions}
        </div>

        {space.topic ? (
          <p className="px-3 mt-6 whitespace-pre-wrap text-sm leading-6 text-muted-foreground">
            {space.topic}
          </p>
        ) : (
          <p className="mt-6 text-sm leading-6 text-muted-foreground">
            {t("spaces.descriptionFallback", {
              defaultValue: "This space organizes related rooms and subspaces. Pick up where you left off or add another room to the collection.",
            })}
          </p>
        )}

        <div className="mt-6 flex flex-wrap gap-3 text-sm text-muted-foreground">
          <div className="rounded-full border border-border bg-background px-3 py-1.5">
            {roomCountLabel(displayedRoomCount)}
          </div>
          <div className="rounded-full border border-border bg-background px-3 py-1.5">
            {spaceCountLabel(displayedSpaceCount)}
          </div>
          <div className="rounded-full border border-border bg-background px-3 py-1.5">
            {unreadCountLabel(spaceUnreadCount)}
          </div>
        </div>
      </div>
    </div>
  );
}

export function SpaceInvitePanel({
  space,
  action,
  error,
  onAccept,
  onDecline,
}: {
  space: SpaceSummary;
  action: "accept" | "decline" | null;
  error: string | null;
  onAccept: () => void;
  onDecline: () => void;
}) {
  const { t } = useTranslation();

  return (
    <section className="rounded-3xl border border-border bg-card p-6">
      <div className="flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="text-xs font-semibold uppercase tracking-[0.18em] text-muted-foreground">
            {t("spaces.invite.label", { defaultValue: "Invitation" })}
          </div>
          <h2 className="mt-2 text-lg font-semibold text-foreground">
            {t("spaces.invite.title", {
              spaceName: space.display_name,
              defaultValue: "You're invited to {{spaceName}}",
            })}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("spaces.invite.description", {
              defaultValue: "Accept the invitation before viewing and joining rooms in this space.",
            })}
          </p>
          {error && (
            <p className="mt-3 text-sm text-destructive" role="alert">
              {error}
            </p>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          <Button
            type="button"
            disabled={action !== null}
            onClick={onAccept}
          >
            <Check className="h-4 w-4" />
            {action === "accept"
              ? t("spaces.invite.accepting", { defaultValue: "Accepting..." })
              : t("spaces.invite.accept", { defaultValue: "Accept" })}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={action !== null}
            onClick={onDecline}
          >
            <X className="h-4 w-4" />
            {action === "decline"
              ? t("spaces.invite.declining", { defaultValue: "Declining..." })
              : t("spaces.invite.decline", { defaultValue: "Decline" })}
          </Button>
        </div>
      </div>
    </section>
  );
}

export function SpaceUpgradeNotices({
  space,
  successorSpace,
  predecessorSpace,
  onOpenSpace,
}: {
  space: SpaceSummary;
  successorSpace: SpaceSummary | null;
  predecessorSpace: SpaceSummary | null;
  onOpenSpace: (spaceId: string) => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      {space.upgrade.successor_room_id && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/25 bg-warning/10 px-4 py-3 text-sm">
          <div className="min-w-0">
            <div className="font-medium text-foreground">
              {t("spaces.upgrade.oldSpace.title", { defaultValue: "This space was upgraded" })}
            </div>
            <div className="mt-1 break-all text-muted-foreground">
              {space.upgrade.successor_reason
                ?? successorSpace?.display_name
                ?? space.upgrade.successor_room_id}
            </div>
          </div>
          {successorSpace ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onOpenSpace(successorSpace.space_id)}
            >
              <ArrowRight className="h-4 w-4" />
              {t("spaces.upgrade.oldSpace.openReplacement", { defaultValue: "Open replacement" })}
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">
              {t("spaces.upgrade.oldSpace.replacementUnavailable", { defaultValue: "Replacement not available locally" })}
            </span>
          )}
        </div>
      )}

      {!space.upgrade.successor_room_id && predecessorSpace && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 text-sm">
          <div className="font-medium text-foreground">
            {t("spaces.upgrade.newSpace.title", { defaultValue: "This space replaces an older space." })}
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => onOpenSpace(predecessorSpace.space_id)}
          >
            <History className="h-4 w-4" />
            {t("spaces.upgrade.newSpace.openHistory", { defaultValue: "Open old history" })}
          </Button>
        </div>
      )}
    </>
  );
}
