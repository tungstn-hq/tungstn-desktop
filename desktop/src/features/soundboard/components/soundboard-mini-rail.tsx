import { Fragment, useEffect, useRef } from "react";
import type { ReactNode } from "react";
import { Star, User } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { TungstnMark } from "@/components/ui/tungstn-mark";
import { cn } from "@/lib/utils";
import { spaceRailAvatarColor } from "@/shared/avatar-gradient";
import type { SoundboardMiniRailItem } from "./soundboard-picker-rows";

const MINI_RAIL_BUTTON_TRANSITION_CLASS =
  "transition-[border-radius,background-color,border-color,color,box-shadow] duration-150 ease-out motion-reduce:transition-none";

export interface SoundboardMiniRailProps {
  clientId: string;
  items: readonly SoundboardMiniRailItem[];
  activeSectionId: string | null;
  onSelectSection: (sectionId: string) => void;
}

function renderSystemRailIcon(kind: SoundboardMiniRailItem["kind"]): ReactNode {
  if (kind === "favorites") {
    return <Star className="size-4" aria-hidden="true" />;
  }
  if (kind === "personal") {
    return <User className="size-4" aria-hidden="true" />;
  }
  return <TungstnMark className="size-4" />;
}

export function SoundboardMiniRail({
  clientId,
  items,
  activeSectionId,
  onSelectSection,
}: SoundboardMiniRailProps) {
  const { t } = useTranslation();
  const itemRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  useEffect(() => {
    if (!activeSectionId) return;
    const node = itemRefs.current.get(activeSectionId);
    node?.scrollIntoView?.({ block: "nearest" });
  }, [activeSectionId]);

  if (items.length === 0) {
    return null;
  }

  return (
    <TooltipProvider>
      <nav
        data-slot="soundboard-mini-rail"
        aria-label={t("soundboard.popover.railAria", {
          defaultValue: "Soundboard sections",
        })}
        className="flex w-12 shrink-0 flex-col items-center gap-1.5 overflow-y-auto border-r border-border/60 py-2 [scrollbar-width:none]"
      >
        {items.map((item, index) => {
          const isActive = item.id === activeSectionId;
          const prevItem = index > 0 ? (items[index - 1] ?? null) : null;
          const showDividerBefore =
            item.kind === "built_in"
            && prevItem !== null
            && prevItem.kind !== "built_in"
            && prevItem.kind !== "favorites";
          const showDividerAfter =
            item.kind === "favorites" && index < items.length - 1;
          const isAvatarItem = item.kind === "space" || item.kind === "room";

          let idleSurfaceClass = "rounded-lg hover:rounded-xl";
          let activeSurfaceClass = "rounded-xl";
          if (!isAvatarItem) {
            const idleTextClass =
              item.kind === "built_in"
                ? "text-primary"
                : "text-muted-foreground hover:text-foreground";
            idleSurfaceClass = cn(
              "rounded-lg border border-border/70 bg-card hover:rounded-xl",
              idleTextClass,
            );
            activeSurfaceClass = "rounded-xl border border-primary";
          }

          return (
            <Fragment key={item.id}>
              {showDividerBefore ? (
                <div
                  data-slot="soundboard-mini-rail-divider"
                  className="my-0.5 h-px w-5 shrink-0 rounded-full bg-border/70"
                  aria-hidden="true"
                />
              ) : null}

              <div
                ref={(node) => {
                  if (node) {
                    itemRefs.current.set(item.id, node);
                  } else {
                    itemRefs.current.delete(item.id);
                  }
                }}
                className="group/rail-item relative flex w-full items-center justify-center"
              >
                <span
                  data-slot="soundboard-mini-rail-indicator"
                  data-state={isActive ? "active" : "idle"}
                  aria-hidden="true"
                  className={cn(
                    "pointer-events-none absolute left-0 top-1/2 w-1 -translate-y-1/2 rounded-r-full bg-foreground transition-[height,transform] duration-150 ease-out motion-reduce:transition-none",
                    isActive
                      ? "h-5 translate-x-0"
                      : "h-0 -translate-x-1/2 group-hover/rail-item:h-2.5 group-hover/rail-item:translate-x-0 group-focus-within/rail-item:h-2.5 group-focus-within/rail-item:translate-x-0",
                  )}
                />

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="rail"
                      data-slot="soundboard-mini-rail-item"
                      data-section-id={item.id}
                      data-section-kind={item.kind}
                      data-active={isActive}
                      aria-current={isActive ? "location" : undefined}
                      aria-label={item.displayName}
                      onClick={() => onSelectSection(item.id)}
                      className={cn(
                        "relative size-8 shrink-0 p-0",
                        MINI_RAIL_BUTTON_TRANSITION_CLASS,
                        isActive ? activeSurfaceClass : idleSurfaceClass,
                      )}
                    >
                      {isAvatarItem ? (
                        <Avatar
                          className="isolate"
                          appearance="space-rail"
                          src={item.avatarUrl}
                          alt={item.displayName}
                          fallback={item.displayName}
                          fallbackColor={spaceRailAvatarColor(
                            item.sourceId ?? item.id,
                          )}
                          clientId={clientId}
                          size="xs"
                        />
                      ) : (
                        renderSystemRailIcon(item.kind)
                      )}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="left" align="center" sideOffset={10}>
                    {item.displayName}
                  </TooltipContent>
                </Tooltip>
              </div>

              {showDividerAfter ? (
                <div
                  data-slot="soundboard-mini-rail-divider"
                  className="my-0.5 h-px w-5 shrink-0 rounded-full bg-border/70"
                  aria-hidden="true"
                />
              ) : null}
            </Fragment>
          );
        })}
      </nav>
    </TooltipProvider>
  );
}
