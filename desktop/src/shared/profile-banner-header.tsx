import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export const PROFILE_BANNER_ASPECT_RATIO = 5 / 2;
export const PROFILE_BANNER_THUMB_WIDTH = 640;
export const PROFILE_BANNER_THUMB_HEIGHT = 480;
export const PROFILE_BANNER_THUMB_METHOD = "scale" as const;

export interface ProfileBannerHeaderProps {
  accentColor: string;
  hasBanner: boolean;
  compactWhenEmpty?: boolean;
  staticSrc?: string | null;
  staticAlt?: string;
  staticLoaded?: boolean;
  animatedSrc?: string | null;
  showScrimWhenEmpty?: boolean;
  onStaticLoad?: () => void;
  onStaticError?: () => void;
  onAnimatedError?: () => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
  children?: ReactNode;
  overlay?: ReactNode;
}

export function ProfileBannerHeader({
  accentColor,
  hasBanner,
  compactWhenEmpty = false,
  staticSrc = null,
  staticAlt = "",
  staticLoaded = true,
  animatedSrc = null,
  showScrimWhenEmpty = false,
  onStaticLoad,
  onStaticError,
  onAnimatedError,
  onPointerEnter,
  onPointerLeave,
  children,
  overlay,
}: ProfileBannerHeaderProps) {
  const decorative = staticAlt.length === 0;
  let mediaContent: ReactNode = null;
  if (children) {
    mediaContent = children;
  } else if (hasBanner && staticSrc) {
    const staticVisibilityClass = staticLoaded ? "opacity-100" : "opacity-0";
    mediaContent = (
      <>
        <img
          src={staticSrc}
          alt={staticAlt}
          aria-hidden={decorative || undefined}
          className={cn(
            "absolute inset-0 h-full w-full object-cover object-center transition-opacity duration-100",
            staticVisibilityClass,
          )}
          onLoad={onStaticLoad}
          onError={onStaticError}
        />
        {animatedSrc && (
          <img
            src={animatedSrc}
            alt=""
            aria-hidden="true"
            className="absolute inset-0 h-full w-full object-cover object-center"
            onError={onAnimatedError}
          />
        )}
      </>
    );
  }

  return (
    <div
      className={hasBanner || !compactWhenEmpty ? "relative aspect-[5/2] w-full" : "relative h-14"}
      style={{
        background: `linear-gradient(135deg, color-mix(in oklch, ${accentColor} 40%, transparent), color-mix(in oklch, ${accentColor} 20%, var(--color-secondary)))`,
      }}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
    >
      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        {mediaContent}
        {(hasBanner || showScrimWhenEmpty) && (
          <div
            className="pointer-events-none absolute inset-0 bg-linear-to-t from-black/35 to-transparent"
            aria-hidden="true"
          />
        )}
      </div>
      {overlay}
    </div>
  );
}
