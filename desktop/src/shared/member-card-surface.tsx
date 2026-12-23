import { forwardRef, type CSSProperties, type ReactNode } from "react";
import { cn } from "@/lib/utils";

export const MEMBER_CARD_BG_ASPECT_RATIO = 9 / 2;
export const MEMBER_CARD_THUMB_WIDTH = 640;
export const MEMBER_CARD_THUMB_HEIGHT = 480;
export const MEMBER_CARD_THUMB_METHOD = "scale" as const;

export const MEMBER_CARD_SURFACE_CLASS =
  "group relative flex min-w-0 items-center gap-2.5 overflow-hidden rounded-md px-2 py-1.5";
export const MEMBER_CARD_ACTIVE_RING_CLASS = "ring-1 ring-inset ring-border/40";

// Fade the background image's alpha directly instead of stacking a translucent
// scrim over an opaque <img> inside `overflow-hidden rounded-md`, which avoids
// Skia double-clip conflation halos along rounded corners.
const MEMBER_CARD_IMAGE_MASK =
  "linear-gradient(to right, rgb(0 0 0 / 0.12) 0%, rgb(0 0 0 / 0.28) 50%, rgb(0 0 0 / 0.67) 100%)";

const MEMBER_CARD_MASK_STYLE: CSSProperties = {
  maskImage: MEMBER_CARD_IMAGE_MASK,
  WebkitMaskImage: MEMBER_CARD_IMAGE_MASK,
};

export interface MemberCardBackgroundMediaProps {
  active?: boolean;
  staticSrc?: string | null;
  staticLoaded?: boolean;
  animatedSrc?: string | null;
  interactive?: boolean;
  onStaticLoad?: () => void;
  onStaticError?: () => void;
  onAnimatedError?: () => void;
  children?: ReactNode;
}

export const MemberCardBackgroundMedia = forwardRef<
  HTMLSpanElement,
  MemberCardBackgroundMediaProps
>(function MemberCardBackgroundMedia(
  {
    active = false,
    staticSrc = null,
    staticLoaded = true,
    animatedSrc = null,
    interactive = false,
    onStaticLoad,
    onStaticError,
    onAnimatedError,
    children,
  },
  ref,
) {
  let content: ReactNode = null;
  if (active) {
    if (children) {
      content = children;
    } else if (staticSrc) {
      const staticVisibilityClass = staticLoaded ? "opacity-100" : "opacity-0";
      content = (
        <>
          <img
            src={staticSrc}
            alt=""
            decoding="async"
            data-slot="member-card-background-static"
            className={cn(
              "absolute inset-0 h-full w-full object-cover object-center transition-opacity duration-150",
              staticVisibilityClass,
            )}
            onLoad={onStaticLoad}
            onError={onStaticError}
          />
          {animatedSrc && (
            <img
              src={animatedSrc}
              alt=""
              decoding="async"
              data-slot="member-card-background-animated"
              className="absolute inset-0 h-full w-full object-cover object-center"
              onError={onAnimatedError}
            />
          )}
        </>
      );
    }
  }

  return (
    <span
      ref={ref}
      aria-hidden="true"
      data-slot="member-card-background"
      className={cn(
        "pointer-events-none absolute inset-0 z-0",
        active && "opacity-90 transition-opacity duration-150",
        active && interactive && "group-hover:opacity-100",
      )}
      style={active ? MEMBER_CARD_MASK_STYLE : undefined}
    >
      {content}
    </span>
  );
});

export interface MemberCardRowBodyProps {
  avatar: ReactNode;
  displayName: ReactNode;
  userId: ReactNode;
}

export function MemberCardRowBody({
  avatar,
  displayName,
  userId,
}: MemberCardRowBodyProps) {
  return (
    <>
      <div className="relative z-10 flex size-6 shrink-0 items-center justify-center">
        {avatar}
      </div>
      <div className="relative z-10 min-w-0 flex-1">
        <p className="min-w-0 whitespace-nowrap text-sm font-semibold leading-snug text-foreground">
          {displayName}
        </p>
        <p className="truncate text-xs leading-snug text-muted-foreground">
          {userId}
        </p>
      </div>
    </>
  );
}
