import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BadgeAlert, BadgeCheck, BadgeQuestionMark } from "lucide-react";
import {
  ConnectedUserName,
  profileCache,
  readableUsernameColors,
  useUsernameViewerPolicy,
} from "@/features/profile";
import * as roomBridge from "@/core/bridge/rooms";
import * as spaceBridge from "@/core/bridge/spaces";
import * as verificationBridge from "@/core/bridge/verification";
import type { UserProfile } from "@/generated/bindings";
import { useRoomStore } from "@/stores/room-store";
import { Avatar } from "@/components/ui/avatar";
import { useAvatarMotionActive } from "@/components/avatar-motion";
import { UserMenuRoomContext } from "@/components/user-context-menu";
import { Badge } from "@/components/ui/badge";
import { CopyText } from "@/components/ui/copy-text";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type {
  IgnoredDeviceTrustOverride,
  MemberInfo,
  UserIdentityVerificationState,
} from "@/core/types";
import { useVerificationStore } from "@/features/verification";
import {
  PowerLevelTagIcon,
  powerLevelTagBadgeStyle,
  resolveMemberTag,
  useRoomPowerLevelTags,
} from "@/features/room-members";
import { useClientStore } from "@/stores/client-store";
import { useTranslation } from "react-i18next";
import {
  getImageLoadStatus,
  markImageLoadFailed,
  markImageLoaded,
} from "@/shared/image-load-cache";
import {
  buildMediaThumbnailCacheUrl,
  buildOriginalMediaCacheUrl,
  isMxcUrl,
} from "@/shared/media-thumbnail-cache-url";
import {
  PROFILE_BANNER_THUMB_HEIGHT,
  PROFILE_BANNER_THUMB_METHOD,
  PROFILE_BANNER_THUMB_WIDTH,
  ProfileBannerHeader,
} from "@/shared/profile-banner-header";

// ── Helpers ────────────────────────────────────────────────────────────────

const AVATAR_COLORS = [
  "#6366f1", "#8b5cf6", "#ec4899", "#f43f5e",
  "#f97316", "#22c55e", "#14b8a6", "#3b82f6",
];

function colorFor(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h * 31) + s.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length]!;
}

function presenceDotClass(presence: MemberInfo["presence"]): string {
  switch (presence) {
    case "Online":      return "bg-success";
    case "Unavailable": return "bg-warning";
    default:            return "bg-muted-foreground/60";
  }
}

function presenceLabel(presence: Exclude<MemberInfo["presence"], "Unknown">): string {
  switch (presence) {
    case "Online":      return "Online";
    case "Unavailable": return "Away";
    case "Offline":     return "Offline";
  }
}

function canStartIdentityVerification(
  state: UserIdentityVerificationState,
): boolean {
  switch (state) {
    case "unverified":
    case "verification_violation":
      return true;
    case "unknown":
    case "verified":
      return false;
    default:
      state satisfies never;
      return false;
  }
}

export function UserIdentityVerificationBadge({
  state,
}: {
  state: UserIdentityVerificationState;
}) {
  const { t } = useTranslation();
  const view = (() => {
    switch (state) {
      case "unknown":
        return {
          Icon: BadgeQuestionMark,
          iconClassName: "text-muted-foreground",
          title: t("userInfo.verification.status.unavailable.title", {
            defaultValue: "Verification unavailable",
          }),
          description: t("userInfo.verification.status.unavailable.description", {
            defaultValue:
              "This user does not currently expose a cross-signing identity that can be verified.",
          }),
        };
      case "unverified":
        return {
          Icon: BadgeQuestionMark,
          iconClassName: "text-muted-foreground",
          title: t("userInfo.verification.status.unverified.title", {
            defaultValue: "Not verified",
          }),
          description: t("userInfo.verification.status.unverified.description", {
            defaultValue:
              "You have not verified this user's identity. Compare emoji to confirm you are talking to the right person.",
          }),
        };
      case "verified":
        return {
          Icon: BadgeCheck,
          iconClassName: "text-success",
          title: t("userInfo.verification.status.verified.title", {
            defaultValue: "Verified",
          }),
          description: t("userInfo.verification.status.verified.description", {
            defaultValue:
              "You have verified this user's identity. Their current cross-signing identity is trusted.",
          }),
        };
      case "verification_violation":
        return {
          Icon: BadgeAlert,
          iconClassName: "text-destructive",
          title: t("userInfo.verification.status.violation.title", {
            defaultValue: "Identity changed",
          }),
          description: t("userInfo.verification.status.violation.description", {
            defaultValue:
              "This user's previously verified identity changed. Verify them again before trusting it.",
          }),
        };
      default:
        state satisfies never;
        return null;
    }
  })();

  if (!view) return null;

  const { Icon, iconClassName, title, description } = view;

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            role="img"
            tabIndex={0}
            aria-label={title}
            className="inline-flex size-5 shrink-0 cursor-help items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
            data-testid="user-identity-verification-badge"
            data-verification-state={state}
          >
            <Icon className={`size-4 ${iconClassName}`} aria-hidden="true" />
          </span>
        </TooltipTrigger>
        <TooltipContent
          side="top"
          align="start"
          sideOffset={8}
          className="max-w-64 items-start gap-2 py-2"
        >
          <Icon className={`mt-0.5 size-4 shrink-0 ${iconClassName}`} aria-hidden="true" />
          <span className="min-w-0">
            <span className="block font-semibold">{title}</span>
            <span className="mt-0.5 block leading-snug text-secondary-foreground/75">
              {description}
            </span>
          </span>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

// ── Component ──────────────────────────────────────────────────────────────

const POPOVER_WIDTH = 280;
const GAP           = 8;

export interface UserInfoPopoverProps {
  userId: string;
  clientId: string;
  anchorRect: DOMRect;
  onClose: () => void;
  kind?: "room" | "space";
  initialMember?: MemberInfo | null;
}

export function UserInfoPopover({
  userId,
  clientId,
  anchorRect,
  onClose,
  kind = "room",
  initialMember = null,
}: UserInfoPopoverProps) {
  const { t } = useTranslation();
  const sourceRoomId = useContext(UserMenuRoomContext);
  const ownUserId = useClientStore((state) => state.myProfile?.user_id ?? null);
  const requestUserVerification = useVerificationStore(
    (state) => state.requestUserVerification,
  );
  const popoverRef = useRef<HTMLDivElement>(null);
  const [member, setMember]   = useState<MemberInfo | null>(initialMember);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [trustOverrides, setTrustOverrides] = useState<IgnoredDeviceTrustOverride[]>([]);
  const [resettingDeviceId, setResettingDeviceId] = useState<string | null>(null);
  const [trustOverrideError, setTrustOverrideError] = useState<string | null>(null);
  const [isStartingVerification, setIsStartingVerification] = useState(false);
  const [verificationError, setVerificationError] = useState<string | null>(null);
  const [identityVerificationState, setIdentityVerificationState] =
    useState<UserIdentityVerificationState | null>(null);
  const [loading, setLoading] = useState(initialMember === null);
  const [bannerHovered, setBannerHovered] = useState(false);
  const [bannerLoadedUrl, setBannerLoadedUrl] = useState<string | null>(null);
  const [bannerFailedUrl, setBannerFailedUrl] = useState<string | null>(null);
  const [animatedBannerFailedUrl, setAnimatedBannerFailedUrl] = useState<string | null>(null);
  const avatarMotionActive = useAvatarMotionActive();
  const prefersReducedMotion =
    typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const { activeRoomId, rooms } = useRoomStore.getState();
  const effectiveRoomId = sourceRoomId ?? rooms.find((r) => r.room_id === activeRoomId)?.room_id ?? null;
  const { ctx, powerLevels, tagByUserId } = useRoomPowerLevelTags(clientId, effectiveRoomId, {
    enabled: Boolean(effectiveRoomId),
    kind,
  });
  const viewer = useUsernameViewerPolicy();
  const resolvedTag = useMemo(() => {
    if (powerLevels) {
      return tagByUserId.get(userId) ?? null;
    }
    if (member) {
      return resolveMemberTag(member, ctx, powerLevels);
    }
    return null;
  }, [ctx, member, powerLevels, tagByUserId, userId]);
  const roleBadgeStyle = useMemo(() => {
    if (!resolvedTag?.color || viewer.forced) return undefined;
    const backgrounds = viewer.backgrounds.popover;
    const displayColor = backgrounds.length > 0
      ? (readableUsernameColors([resolvedTag.color], backgrounds)?.[0] ?? resolvedTag.color)
      : resolvedTag.color;
    return powerLevelTagBadgeStyle(displayColor);
  }, [resolvedTag?.color, viewer.backgrounds.popover, viewer.forced]);

  // Room-member state is the fast SDK-owned source for the card shell.
  // Homeserver profile fields, trust overrides, and identity state enrich it
  // independently so a slow remote profile endpoint cannot hold the card open
  // on a skeleton.
  useEffect(() => {
    const { activeRoomId, rooms } = useRoomStore.getState();
    const roomId = sourceRoomId ?? rooms.find((r) => r.room_id === activeRoomId)?.room_id;

    let memberPromise: Promise<MemberInfo | null> = Promise.resolve(initialMember);
    if (roomId) {
      let fetchMembers: ((cId: string, rId: string) => Promise<MemberInfo[]>) | null = null;
      if (kind === "space" && typeof spaceBridge.getSpaceMembers === "function") {
        fetchMembers = spaceBridge.getSpaceMembers;
      } else if (kind !== "space" && typeof roomBridge.getRoomMembers === "function") {
        fetchMembers = roomBridge.getRoomMembers;
      }
      if (fetchMembers) {
        memberPromise = fetchMembers(clientId, roomId)
          .then((members) => members.find((m) => m.user_id === userId) ?? initialMember)
          .catch(() => initialMember);
      }
    }

    let cancelled = false;
    void memberPromise.then((roomMember) => {
      if (cancelled) return;
      setMember(roomMember);
      setLoading(false);
    });
    void profileCache
      .request(clientId, userId, { explicit: true })
      .then((userProfile) => {
        if (cancelled) return;
        setProfile(userProfile);
      })
      .catch(() => undefined);
    void verificationBridge
      .getIgnoredDeviceTrustOverrides(clientId, userId)
      .then((overrides) => {
        if (cancelled) return;
        setTrustOverrides(overrides);
      })
      .catch(() => undefined);
    void verificationBridge
      .getUserIdentityVerificationState(clientId, userId)
      .then((verificationState) => {
        if (cancelled) return;
        setIdentityVerificationState(verificationState);
      })
      .catch(() => {
        if (cancelled) return;
        setIdentityVerificationState(null);
      });

    return () => {
      cancelled = true;
    };
  }, [userId, clientId, sourceRoomId, kind, initialMember]);

  const handleResetTrustOverride = async (deviceId: string) => {
    if (resettingDeviceId) return;
    setResettingDeviceId(deviceId);
    setTrustOverrideError(null);
    try {
      await verificationBridge.resetIgnoredDeviceTrust(clientId, userId, deviceId);
      setTrustOverrides((current) => current.filter((entry) => entry.device_id !== deviceId));
    } catch (error) {
      setTrustOverrideError(error instanceof Error ? error.message : String(error));
    } finally {
      setResettingDeviceId(null);
    }
  };

  const handleStartVerification = async () => {
    if (isStartingVerification) return;
    setIsStartingVerification(true);
    setVerificationError(null);
    try {
      await requestUserVerification(clientId, userId);
      onClose();
    } catch (error) {
      setVerificationError(error instanceof Error ? error.message : String(error));
      setIsStartingVerification(false);
    }
  };

  // Close on click outside.
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, { capture: true });
    return () => document.removeEventListener("pointerdown", onPointerDown, { capture: true });
  }, [onClose]);

  // Close on Escape.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  // ── Position ───────────────────────────────────────────────────────────────
  // Prefer above when there is more space above the anchor than below.
  // Use `bottom` (not `top`) when placing above so the card grows upward and
  // the gap stays constant regardless of how tall the content ends up being.
  const popoverWidth = window.innerWidth > GAP * 2
    ? Math.min(POPOVER_WIDTH, window.innerWidth - GAP * 2)
    : POPOVER_WIDTH;
  const maxViewportHeight = Math.max(0, window.innerHeight - GAP * 2);
  const availableAbove = anchorRect.top - GAP * 2;
  const availableBelow = window.innerHeight - anchorRect.bottom - GAP * 2;
  const isAbove = availableAbove > availableBelow;
  const availableHeight = isAbove ? availableAbove : availableBelow;
  const maxHeight = maxViewportHeight > 0
    ? Math.min(
        maxViewportHeight,
        Math.max(Math.min(160, maxViewportHeight), availableHeight),
      )
    : undefined;
  const left = Math.max(
    GAP,
    Math.min(
      window.innerWidth - popoverWidth - GAP,
      anchorRect.left + anchorRect.width / 2 - popoverWidth / 2,
    ),
  );
  const clampVerticalOffset = (offset: number): number => {
    if (maxHeight === undefined) return offset;
    const maxOffset = Math.max(GAP, window.innerHeight - GAP - maxHeight);
    return Math.max(GAP, Math.min(maxOffset, offset));
  };
  const posStyle = isAbove
    ? { bottom: clampVerticalOffset(window.innerHeight - anchorRect.top + GAP), left, width: popoverWidth }
    : { top: clampVerticalOffset(anchorRect.bottom + GAP), left, width: popoverWidth };
  const cardStyle = maxHeight !== undefined ? { maxHeight } : undefined;

  // ── Derived display values ──────────────────────────────────────────────
  // Prefer profile data (fetched from homeserver) over local member cache.
  const displayName = profile?.display_name ?? member?.display_name ?? userId;
  const avatarUrl   = profile?.avatar_url ?? member?.avatar_url;
  const rawBannerUrl = profile?.banner_url ?? null;
  const bannerThumbnailUrl =
    rawBannerUrl && isMxcUrl(rawBannerUrl)
      ? buildMediaThumbnailCacheUrl({
          clientId,
          source: rawBannerUrl,
          width: PROFILE_BANNER_THUMB_WIDTH,
          height: PROFILE_BANNER_THUMB_HEIGHT,
          method: PROFILE_BANNER_THUMB_METHOD,
          animated: false,
          purpose: "timeline-image-preview",
        })
      : null;
  const bannerFailed = Boolean(
    bannerThumbnailUrl
    && (bannerFailedUrl === bannerThumbnailUrl || getImageLoadStatus(bannerThumbnailUrl) === "error"),
  );
  const hasBanner = Boolean(bannerThumbnailUrl && !bannerFailed);
  const bannerLoaded = Boolean(
    bannerThumbnailUrl
    && (bannerLoadedUrl === bannerThumbnailUrl || getImageLoadStatus(bannerThumbnailUrl) === "ok"),
  );
  const shouldPlayAnimatedBanner =
    hasBanner
    && !prefersReducedMotion
    && (bannerHovered || avatarMotionActive);
  const animatedBannerUrl =
    shouldPlayAnimatedBanner && rawBannerUrl
      ? buildOriginalMediaCacheUrl({
          clientId,
          source: rawBannerUrl,
          animatedOnly: true,
        })
      : null;
  const showAnimatedBanner = Boolean(
    animatedBannerUrl && animatedBannerFailedUrl !== animatedBannerUrl,
  );
  const initials    = displayName.slice(0, 2);
  const color       = colorFor(userId);
  const canStartVerification =
    identityVerificationState !== null &&
    canStartIdentityVerification(identityVerificationState);
  const verificationButtonLabel = isStartingVerification
    ? t("userInfo.verification.starting", {
        defaultValue: "Starting verification…",
      })
    : t("userInfo.verification.start", {
        defaultValue: "Verify identity",
      });

  return createPortal(
    <div
      ref={popoverRef}
      className={`fixed z-50 animate-in fade-in-0 zoom-in-95 duration-150 ${isAbove ? "slide-in-from-bottom-2" : "slide-in-from-top-2"}`}
      style={posStyle}
      role="dialog"
      aria-label={`User profile: ${displayName}`}
    >
      <div
        data-slot="user-info-popover-card"
        style={cardStyle}
        className="overflow-x-hidden overflow-y-auto rounded-xl border border-border bg-popover shadow-2xl wrap-anywhere"
      >

        <ProfileBannerHeader
          accentColor={color}
          hasBanner={hasBanner}
          compactWhenEmpty
          staticSrc={bannerThumbnailUrl}
          staticLoaded={bannerLoaded}
          animatedSrc={showAnimatedBanner ? animatedBannerUrl : null}
          onStaticLoad={bannerThumbnailUrl ? () => {
            markImageLoaded(bannerThumbnailUrl);
            setBannerLoadedUrl(bannerThumbnailUrl);
          } : undefined}
          onStaticError={bannerThumbnailUrl ? () => {
            markImageLoadFailed(bannerThumbnailUrl);
            setBannerFailedUrl(bannerThumbnailUrl);
          } : undefined}
          onAnimatedError={animatedBannerUrl ? () => setAnimatedBannerFailedUrl(animatedBannerUrl) : undefined}
          onPointerEnter={() => setBannerHovered(true)}
          onPointerLeave={() => setBannerHovered(false)}
          overlay={(
            <div className="absolute -bottom-8 left-4 z-10 flex">
              <Avatar
                userId={userId}
                src={avatarUrl}
                alt={displayName}
                fallback={initials}
                fallbackColor={color}
                clientId={clientId}
                size="3xl"
                className="bg-popover ring-[3px] ring-popover"
              />
            </div>
          )}
        />

        {/* Body */}
        <div className="px-4 pb-4 pt-10">
          {loading && (
            <div className="space-y-2">
              <Skeleton className="h-4 w-36" />
              <Skeleton className="h-3 w-48" />
              <div className="flex gap-2 pt-1">
                <Skeleton className="h-5 w-16 rounded-full" />
                <Skeleton className="h-5 w-12 rounded-full" />
              </div>
            </div>
          )}
          {!loading && (
            <>
              <div className="flex min-w-0 items-center gap-1.5">
                <p className="min-w-0 whitespace-nowrap text-base font-semibold leading-tight text-foreground">
                  <ConnectedUserName clientId={clientId} userId={userId} text={displayName} surface="popover" />
                </p>
                {identityVerificationState !== null && (
                  <UserIdentityVerificationBadge state={identityVerificationState} />
                )}
              </div>
              <CopyText
                text={userId}
                className="mt-0.5 block max-w-full truncate text-xs text-muted-foreground transition-none hover:text-foreground"
              />

              {member && (
                <div className="mt-3 flex min-w-0 flex-wrap items-center gap-2">
                  <Badge
                    variant="secondary"
                    data-slot="user-role-badge"
                    className="h-5 max-w-full min-w-0 gap-1 px-2 py-0 text-xs"
                    style={roleBadgeStyle}
                  >
                    {resolvedTag && (
                      <PowerLevelTagIcon
                        clientId={clientId}
                        tag={resolvedTag}
                        className="size-3.5 shrink-0"
                      />
                    )}
                    <span className="min-w-0 truncate">
                      {resolvedTag?.name ?? member.role}
                    </span>
                  </Badge>
                  {member.presence !== "Unknown" && (
                    <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                      <span
                        aria-hidden="true"
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${presenceDotClass(member.presence)}`}
                      />
                      {presenceLabel(member.presence)}
                    </span>
                  )}
                </div>
              )}

              {profile?.profile_status && (
                <p className="mt-3 text-xs text-muted-foreground leading-snug">
                  {profile.profile_status}
                </p>
              )}

              {profile?.profile_bio && (
                <p className="mt-2 border-t border-border pt-2 text-xs text-foreground/80 leading-relaxed line-clamp-4">
                  {profile.profile_bio}
                </p>
              )}

              {ownUserId && ownUserId !== userId && canStartVerification && (
                <div className="mt-3 border-t border-border pt-3">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="w-full"
                    disabled={isStartingVerification}
                    onClick={() => { void handleStartVerification(); }}
                  >
                    {verificationButtonLabel}
                  </Button>
                  {verificationError && (
                    <p className="mt-2 text-[11px] text-destructive">{verificationError}</p>
                  )}
                </div>
              )}

              {trustOverrides.length > 0 && (
                <div className="mt-3 border-t border-border pt-3">
                  <p className="text-xs font-medium text-foreground">
                    {t("userInfo.localTrustOverrides.title", {
                      defaultValue: "Local trust overrides",
                    })}
                  </p>
                  <p className="mt-1 text-[11px] leading-snug text-muted-foreground">
                    {t("userInfo.localTrustOverrides.description", {
                      defaultValue:
                        "These Matrix sessions can receive encrypted messages despite unsigned-session warnings.",
                    })}
                  </p>
                  <ul className="mt-2 space-y-2">
                    {trustOverrides.map((override) => (
                      <li
                        key={override.device_id}
                        className="flex min-w-0 items-center gap-2"
                      >
                        <span className="min-w-0 flex-1 truncate text-xs text-foreground">
                          {override.display_name || override.device_id}
                        </span>
                        <Button
                          type="button"
                          variant="link"
                          size="sm"
                          className="h-auto shrink-0 p-0 text-xs"
                          disabled={resettingDeviceId !== null}
                          onClick={() => { void handleResetTrustOverride(override.device_id); }}
                        >
                          {resettingDeviceId === override.device_id
                            ? t("userInfo.localTrustOverrides.resetting", {
                                defaultValue: "Resetting…",
                              })
                            : t("timeline.sendFailure.actions.resetOverride", {
                                defaultValue: "Reset override",
                              })}
                        </Button>
                      </li>
                    ))}
                  </ul>
                  {trustOverrideError && (
                    <p className="mt-2 text-[11px] text-destructive">{trustOverrideError}</p>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
