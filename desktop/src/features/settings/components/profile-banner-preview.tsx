import { ImagePlus, Upload } from "lucide-react";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { openUploadPicker } from "@/core/platform/upload-files";
import { StyledUserName } from "@/features/profile";
import type { ProfileFieldAccess, UsernameStyle } from "@/generated/bindings";
import { cn } from "@/lib/utils";
import { AvatarEditPreview } from "@/shared/avatar-crop-dialog";
import type { PendingAvatarEdit } from "@/shared/avatar-image-service";
import { AvatarUploadTrigger } from "@/shared/avatar-upload-trigger";
import { ImageEditPreview } from "@/shared/image-crop-dialog";
import { scopedMediaUrl } from "@/shared/media-thumbnail-cache-url";
import {
  PROFILE_BANNER_ASPECT_RATIO,
  ProfileBannerHeader,
} from "@/shared/profile-banner-header";
import { colorFor } from "@/shared/user-presentation";

interface ProfileHeaderPreviewEditorProps {
  clientId: string;
  userId: string;
  displayName: string;
  profileStatus: string;
  profileBio: string;
  usernameStyle?: UsernameStyle | null;
  avatarUrl: string | null | undefined;
  bannerUrl: string | null | undefined;
  pendingAvatar: PendingAvatarEdit | null;
  pendingBanner: PendingAvatarEdit | null;
  bannerSupport: ProfileFieldAccess;
  disabled: boolean;
  onSelectAvatarClick: () => void;
  onBannerFileSelected: (file: File) => void;
  onBannerPickerError: (message: string) => void;
  onRetrySupport: () => void;
}

export function ProfileHeaderPreviewEditor({
  clientId,
  userId,
  displayName,
  profileStatus,
  profileBio,
  usernameStyle = null,
  avatarUrl,
  bannerUrl,
  pendingAvatar,
  pendingBanner,
  bannerSupport,
  disabled,
  onSelectAvatarClick,
  onBannerFileSelected,
  onBannerPickerError,
  onRetrySupport,
}: ProfileHeaderPreviewEditorProps) {
  const { t } = useTranslation();
  const bannerInputRef = useRef<HTMLInputElement>(null);

  const currentBanner = scopedMediaUrl(clientId, bannerUrl);
  const effectiveDisplayName = displayName.trim() || userId;
  const initials = effectiveDisplayName.slice(0, 2);
  const accentColor = colorFor(userId);
  const bannerEditable = bannerSupport === "editable";
  const hasBanner = pendingBanner !== null || Boolean(bannerUrl);
  const trimmedStatus = profileStatus.trim();
  const trimmedBio = profileBio.trim();

  const handleBannerInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) onBannerFileSelected(file);
    event.target.value = "";
  };

  let bannerSupportMessage: string | null = null;
  if (bannerSupport === "read_only") {
    bannerSupportMessage = t("settings.account.profile.banner.readOnly", {
      defaultValue: "Your homeserver does not allow editing profile banners.",
    });
  } else if (bannerSupport === "unsupported") {
    bannerSupportMessage = t("settings.account.profile.banner.unsupported", {
      defaultValue: "Your homeserver does not support profile banners.",
    });
  } else if (bannerSupport === "unknown") {
    bannerSupportMessage = t("settings.account.profile.banner.unknown", {
      defaultValue: "Could not check profile banner support on this homeserver.",
    });
  }

  const pendingBannerPreview = pendingBanner ? (
    <ImageEditPreview
      aria-label={t("settings.account.profile.banner.preview", {
        defaultValue: "Profile banner preview",
      })}
      aspectRatio={PROFILE_BANNER_ASPECT_RATIO}
      className="h-full w-full"
      edit={pendingBanner}
    />
  ) : null;

  const avatarPreviewContent = pendingAvatar ? (
    <AvatarEditPreview
      aria-label={effectiveDisplayName}
      className="h-full w-full rounded-full bg-popover"
      edit={pendingAvatar}
    />
  ) : (
    <Avatar
      userId={userId}
      src={avatarUrl}
      alt={effectiveDisplayName}
      fallback={initials}
      fallbackColor={accentColor}
      clientId={clientId}
      size="3xl"
      className="flex h-full w-full bg-popover"
    />
  );

  return (
    <div className="w-full max-w-[19rem] space-y-3">
      <div
        className="overflow-hidden rounded-xl border border-border bg-popover shadow-sm"
        data-testid="profile-card-preview"
      >
        <ProfileBannerHeader
          accentColor={accentColor}
          hasBanner={hasBanner}
          compactWhenEmpty
          staticSrc={pendingBannerPreview ? null : currentBanner}
          staticAlt={t("settings.account.profile.banner.preview", {
            defaultValue: "Profile banner preview",
          })}
          staticLoaded
          overlay={(
            <>
              <Button
                type="button"
                variant="ghost"
                size="inline"
                onClick={() => bannerInputRef.current?.click()}
                disabled={disabled || !bannerEditable}
                aria-label={t("settings.account.profile.banner.change", {
                  defaultValue: "Change banner",
                })}
                className={cn(
                  "group absolute inset-0 z-0 flex h-full w-full items-center justify-center rounded-none bg-black/0 text-white hover:bg-black/45 hover:text-white focus-visible:bg-black/45 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-100",
                  hasBanner ? "px-3" : "pl-[5.5rem] pr-3",
                )}
              >
                <span
                  aria-hidden="true"
                  className="pointer-events-none inline-flex items-center justify-center gap-1.5 rounded-md bg-black/70 px-2.5 py-1 text-xs font-medium text-white opacity-0 shadow-sm transition-none group-hover:opacity-100 group-focus-visible:opacity-100"
                >
                  <ImagePlus className="size-3.5" />
                  {t("settings.account.profile.banner.change", {
                    defaultValue: "Change banner",
                  })}
                </span>
              </Button>
              <div className="absolute -bottom-8 left-4 z-10 flex">
                <SimpleTooltip
                  content={t("settings.account.profile.avatar.change", {
                    defaultValue: "Change avatar",
                  })}
                >
                  <AvatarUploadTrigger
                    onClick={onSelectAvatarClick}
                    className="h-16 w-16 ring-[3px] ring-popover"
                    aria-label={t("settings.account.profile.avatar.change", {
                      defaultValue: "Change avatar",
                    })}
                    disabled={disabled}
                    overlay={<Upload className="size-5 text-white" />}
                    overlayContentClassName="h-full w-full rounded-full bg-black/40 p-0 shadow-none"
                  >
                    {avatarPreviewContent}
                  </AvatarUploadTrigger>
                </SimpleTooltip>
              </div>
            </>
          )}
        >
          {pendingBannerPreview}
        </ProfileBannerHeader>

        <div className="px-4 pb-4 pt-10">
          <div className="flex min-w-0 items-center gap-1.5">
            <p className="min-w-0 whitespace-nowrap text-base font-semibold leading-tight text-foreground">
              <StyledUserName
                clientId={clientId}
                userId={userId}
                text={effectiveDisplayName}
                style={usernameStyle}
                surface="popover"
                authoring
              />
            </p>
          </div>
          <p className="mt-0.5 truncate text-xs text-muted-foreground">{userId}</p>

          {trimmedStatus && (
            <p className="mt-3 break-words text-xs leading-snug text-muted-foreground">
              {profileStatus}
            </p>
          )}

          {trimmedBio && (
            <p className="mt-2 whitespace-pre-line break-words border-t border-border pt-2 text-xs leading-relaxed text-foreground/80 line-clamp-4">
              {profileBio}
            </p>
          )}
        </div>
      </div>

      {bannerSupportMessage && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          <span>{bannerSupportMessage}</span>
          {bannerSupport === "unknown" && (
            <Button type="button" variant="ghost" size="sm" onClick={onRetrySupport}>
              {t("common.actions.retry", { defaultValue: "Retry" })}
            </Button>
          )}
        </div>
      )}

      <Input
        ref={bannerInputRef}
        key={`banner-${clientId}`}
        type="file"
        onClick={(event) =>
          openUploadPicker(
            event,
            "avatar",
            (files) => {
              const file = files[0];
              if (file) onBannerFileSelected(file);
            },
            onBannerPickerError,
          )
        }
        accept="image/jpeg,image/png,image/gif,image/webp"
        className="hidden"
        onChange={handleBannerInputChange}
      />
    </div>
  );
}
