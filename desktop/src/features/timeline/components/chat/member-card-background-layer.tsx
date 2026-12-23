import { useEffect, useRef, useState } from "react";
import {
  useAvatarAutoplayActive,
  useAvatarInteractionActive,
} from "@/components/avatar-motion";
import { useCachedProfile } from "@/features/profile";
import {
  getImageLoadStatus,
  markImageLoadFailed,
  markImageLoaded,
} from "@/shared/image-load-cache";
import {
  buildMediaThumbnailCacheUrl,
  isMxcUrl,
  scopedMediaUrl,
} from "@/shared/media-thumbnail-cache-url";
import {
  MEMBER_CARD_THUMB_HEIGHT,
  MEMBER_CARD_THUMB_METHOD,
  MEMBER_CARD_THUMB_WIDTH,
  MemberCardBackgroundMedia,
} from "@/shared/member-card-surface";

const MAX_AUTOPLAY_MEMBER_CARDS = 6;

interface CardVisibilityEntry {
  visible: boolean;
  eligibleForAutoplay: boolean;
  autoplayGranted: boolean;
  update: (visible: boolean, autoplayGranted: boolean) => void;
}

const observedCards = new Map<Element, CardVisibilityEntry>();
let sharedObserver: IntersectionObserver | undefined;

function allocateAutoplaySlots(): void {
  let remaining = MAX_AUTOPLAY_MEMBER_CARDS;
  for (const entry of observedCards.values()) {
    const granted = entry.visible && entry.eligibleForAutoplay && remaining > 0;
    if (granted) remaining -= 1;
    entry.autoplayGranted = granted;
    entry.update(entry.visible, granted);
  }
}

function registerMemberCardElement(
  element: Element,
  eligibleForAutoplay: boolean,
  update: CardVisibilityEntry["update"],
) {
  if (!sharedObserver && typeof IntersectionObserver !== "undefined") {
    sharedObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const record = observedCards.get(entry.target);
        if (record) {
          record.visible = entry.isIntersecting && entry.intersectionRatio > 0;
        }
      }
      allocateAutoplaySlots();
    });
  }

  observedCards.set(element, {
    visible: false,
    eligibleForAutoplay,
    autoplayGranted: false,
    update,
  });
  sharedObserver?.observe(element);

  return {
    setEligible(nextEligible: boolean) {
      const record = observedCards.get(element);
      if (!record || record.eligibleForAutoplay === nextEligible) return;
      record.eligibleForAutoplay = nextEligible;
      allocateAutoplaySlots();
    },
    unregister() {
      sharedObserver?.unobserve(element);
      observedCards.delete(element);
      allocateAutoplaySlots();
      if (observedCards.size === 0) {
        sharedObserver?.disconnect();
        sharedObserver = undefined;
      }
    },
  };
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return undefined;
    }
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReduced(media.matches);
    onChange();
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  return reduced;
}

export interface MemberCardBackgroundLayerProps {
  clientId: string;
  userId: string;
  onActiveChange?: (active: boolean) => void;
}

/**
 * Renders a member list row's optional 9:2 background and readability scrim.
 *
 * Mount this component ONLY when `ui.show_member_card_backgrounds` has loaded
 * as `true` and the list is in `"default"` density so disabled / loading /
 * compact states perform zero `profileCache.observe()` calls and zero media
 * URL requests.
 */
export function MemberCardBackgroundLayer({
  clientId,
  userId,
  onActiveChange,
}: MemberCardBackgroundLayerProps) {
  const containerRef = useRef<HTMLSpanElement>(null);
  const registrationRef = useRef<ReturnType<typeof registerMemberCardElement> | null>(null);
  const [{ visible, autoplayGranted }, setVisibility] = useState({
    visible: false,
    autoplayGranted: false,
  });
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [animatedFailedUrl, setAnimatedFailedUrl] = useState<string | null>(null);

  const autoplayActive = useAvatarAutoplayActive();
  const isHovered = useAvatarInteractionActive();
  const prefersReducedMotion = usePrefersReducedMotion();

  // Observe profileCache independently of ConnectedUserName, strictly gated on viewport visibility.
  const profile = useCachedProfile(clientId, userId, visible);
  const cardBg =
    profile?.member_card_background_state === "valid"
      ? profile.member_card_background
      : null;

  const validMxcUrl = cardBg && isMxcUrl(cardBg.url) ? cardBg.url : null;
  const eligibleForAutoplay = Boolean(
    validMxcUrl && cardBg?.animated && autoplayActive && !prefersReducedMotion,
  );

  useEffect(() => {
    const node = containerRef.current;
    if (!node) return undefined;
    const handle = registerMemberCardElement(
      node,
      eligibleForAutoplay,
      (nextVisible, nextAutoplayGranted) => {
        setVisibility((current) =>
          current.visible === nextVisible && current.autoplayGranted === nextAutoplayGranted
            ? current
            : { visible: nextVisible, autoplayGranted: nextAutoplayGranted },
        );
      },
    );
    registrationRef.current = handle;
    return () => {
      handle.unregister();
      registrationRef.current = null;
    };
  }, []);

  useEffect(() => {
    registrationRef.current?.setEligible(eligibleForAutoplay);
  }, [eligibleForAutoplay]);

  const staticThumbnailUrl =
    visible && validMxcUrl
      ? buildMediaThumbnailCacheUrl({
          clientId,
          source: validMxcUrl,
          width: MEMBER_CARD_THUMB_WIDTH,
          height: MEMBER_CARD_THUMB_HEIGHT,
          method: MEMBER_CARD_THUMB_METHOD,
          animated: false,
          purpose: "timeline-image-preview",
        })
      : null;

  const staticFailed = Boolean(
    staticThumbnailUrl
    && (failedUrl === staticThumbnailUrl || getImageLoadStatus(staticThumbnailUrl) === "error"),
  );
  const active = Boolean(staticThumbnailUrl && !staticFailed);
  const staticLoaded = Boolean(
    staticThumbnailUrl
    && (loadedUrl === staticThumbnailUrl || getImageLoadStatus(staticThumbnailUrl) === "ok"),
  );

  const shouldMountAnimated = Boolean(
    active
    && cardBg?.animated
    && validMxcUrl
    && !prefersReducedMotion
    && (isHovered || autoplayGranted),
  );
  const animatedUrl = shouldMountAnimated
    ? scopedMediaUrl(clientId, validMxcUrl) ?? null
    : null;
  const showAnimated = Boolean(animatedUrl && animatedFailedUrl !== animatedUrl);

  useEffect(() => {
    onActiveChange?.(active);
    return () => {
      onActiveChange?.(false);
    };
  }, [active, onActiveChange]);

  return (
    <MemberCardBackgroundMedia
      ref={containerRef}
      active={active}
      interactive
      staticSrc={staticThumbnailUrl}
      staticLoaded={staticLoaded}
      animatedSrc={showAnimated ? animatedUrl : null}
      onStaticLoad={staticThumbnailUrl ? () => {
        markImageLoaded(staticThumbnailUrl);
        setLoadedUrl(staticThumbnailUrl);
      } : undefined}
      onStaticError={staticThumbnailUrl ? () => {
        markImageLoadFailed(staticThumbnailUrl);
        setFailedUrl(staticThumbnailUrl);
      } : undefined}
      onAnimatedError={animatedUrl ? () => setAnimatedFailedUrl(animatedUrl) : undefined}
    />
  );
}
