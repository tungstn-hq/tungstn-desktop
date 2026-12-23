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

const SPACE_AVATAR_CLASS = "rounded-[36%]";
export const SPACE_PAGE_CONTAINER_CLASS =
  "mx-auto w-full max-w-[clamp(48rem,95dvh,80rem)] px-6 lg:px-8";

export interface SpacePageMetrics {
  displayedRoomCount: number;
  displayedSpaceCount: number;
  memberCount: number;
  spaceUnreadCount: number;
  countsReady: boolean;
  roomCountLabel: CountLabel;
  spaceCountLabel: CountLabel;
  memberCountLabel: CountLabel;
  unreadCountLabel: CountLabel;
}

function SpaceMetricsLine({
  metrics,
  className,
}: {
  metrics: SpacePageMetrics;
  className?: string;
}) {
  const {
    displayedRoomCount,
    displayedSpaceCount,
    memberCount,
    spaceUnreadCount,
    countsReady,
    roomCountLabel,
    spaceCountLabel,
    memberCountLabel,
    unreadCountLabel,
  } = metrics;

  const items: Array<{ key: string; label: string; accent?: boolean }> = [];
  if (countsReady) {
    items.push({ key: "rooms", label: roomCountLabel(displayedRoomCount) });
    if (displayedSpaceCount > 0) {
      items.push({ key: "spaces", label: spaceCountLabel(displayedSpaceCount) });
    }
  }
  if (memberCount > 0) {
    items.push({ key: "members", label: memberCountLabel(memberCount) });
  }
  if (spaceUnreadCount > 0) {
    items.push({
      key: "unread",
      label: unreadCountLabel(spaceUnreadCount),
      accent: true,
    });
  }

  if (items.length === 0) {
    return null;
  }

  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground tabular-nums",
        className,
      )}
    >
      {items.map((item, index) => (
        <span key={item.key} className="inline-flex items-center gap-1.5">
          {index > 0 && <span aria-hidden="true">·</span>}
          <span className={cn(item.accent && "font-medium text-primary")}>
            {item.label}
          </span>
        </span>
      ))}
    </div>
  );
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
    <div className="pointer-events-none absolute inset-0 overflow-hidden [mask-image:linear-gradient(to_bottom,black_0%,transparent_55%)]">
      {src ? (
        <img
          src={src}
          alt=""
          aria-hidden="true"
          className="h-full w-full scale-110 object-cover blur-3xl opacity-20"
        />
      ) : (
        <div
          aria-hidden="true"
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
  heroColor,
  heroVisible,
  metrics,
  actions,
}: {
  space: SpaceSummary;
  heroColor: string;
  heroVisible: boolean;
  metrics: SpacePageMetrics;
  actions: ReactNode;
}) {
  return (
    <div
      aria-hidden={heroVisible || undefined}
      inert={heroVisible || undefined}
      className={cn(
        "grid transition-[grid-template-rows] duration-200 motion-reduce:transition-none",
        heroVisible ? "grid-rows-[0fr]" : "grid-rows-[1fr]",
      )}
    >
      <div className="overflow-hidden">
        <header className="flex h-14 shrink-0 items-center border-b border-border bg-background/95 backdrop-blur-sm">
          <div className={cn(SPACE_PAGE_CONTAINER_CLASS, "flex items-center justify-between gap-4")}>
            <div className="flex min-w-0 items-center gap-3">
              <Avatar
                key={space.avatar_url ?? "fallback"}
                src={space.avatar_url}
                alt={space.display_name}
                fallback={space.display_name}
                fallbackColor={heroColor}
                clientId={space.client_id}
                size="md"
                shape="square"
                className={SPACE_AVATAR_CLASS}
              />
              <p
                className="min-w-0 truncate text-sm font-semibold text-foreground"
                title={space.display_name}
              >
                {space.display_name}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-4">
              <SpaceMetricsLine metrics={metrics} className="hidden shrink-0 sm:flex" />
              {actions}
            </div>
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
  const src = scopedMediaUrl(space.client_id, space.banner_url);
  const trimmedTopic = space.topic?.trim() || null;

  return (
    <div ref={heroRef}>
      <div
        className={cn(
          "relative w-full overflow-hidden rounded-2xl border border-border/50 shadow-sm",
          src ? SPACE_BANNER_ASPECT_CLASS : "h-20",
        )}
      >
        {src ? (
          <>
            <img
              src={src}
              alt=""
              aria-hidden="true"
              className="absolute inset-0 h-full w-full object-cover object-top"
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 bg-linear-to-t from-black/30 to-transparent"
            />
          </>
        ) : (
          <div
            aria-hidden="true"
            className="absolute inset-0"
            style={{
              background: `linear-gradient(135deg, color-mix(in oklch, ${heroColor} 45%, var(--color-secondary)), color-mix(in oklch, ${heroColor} 20%, var(--color-secondary)))`,
            }}
          />
        )}
      </div>

      <div className="px-5 pt-3">
        <div className="flex items-start gap-4">
          <div className="relative z-10 -mt-11 shrink-0">
            <Avatar
              key={space.avatar_url ?? "fallback"}
              src={space.avatar_url}
              alt={space.display_name}
              fallback={space.display_name}
              fallbackColor={heroColor}
              fallbackClassName="text-2xl font-semibold"
              clientId={space.client_id}
              size="4xl"
              shape="square"
              className={cn(
                SPACE_AVATAR_CLASS,
                "bg-background shadow-md ring-4 ring-background",
              )}
            />
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-3">
              <h1
                className="min-w-0 truncate text-2xl leading-8 font-semibold text-foreground"
                title={space.display_name}
              >
                {space.display_name}
              </h1>
              {actions}
            </div>
            <SpaceMetricsLine metrics={metrics} className="mt-1" />
          </div>
        </div>

        {trimmedTopic && (
          <p className="mt-3 max-w-2xl whitespace-pre-wrap wrap-anywhere text-sm leading-relaxed text-muted-foreground">
            {trimmedTopic}
          </p>
        )}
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
    <section className="rounded-2xl border border-border bg-card p-6">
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
