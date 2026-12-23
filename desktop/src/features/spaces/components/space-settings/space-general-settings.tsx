import { useEffect, useId, useRef, useState } from "react";
import { DoorOpen, ImagePlus, Loader2, Upload } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { CoreCommandError } from "@/core/bridge/common";
import { canBypassImageMetadataStripping } from "@/core/bridge/image-preparation-errors";
import * as roomBridge from "@/core/bridge/rooms";
import * as spaceBridge from "@/core/bridge/spaces";
import { discardUploadGrant, openUploadPicker } from "@/core/platform/upload-files";
import type { SpaceSettingsState, SpaceSummary } from "@/core/types";
import { roomCanonicalAlias } from "@/lib/matrix-address";
import { cn } from "@/lib/utils";
import {
  AvatarCropDialog,
  AvatarEditPreview,
} from "@/shared/avatar-crop-dialog";
import {
  savePendingAvatar,
  type PendingAvatarEdit,
} from "@/shared/avatar-image-service";
import { AvatarUploadTrigger } from "@/shared/avatar-upload-trigger";
import {
  ImageCropDialog,
  ImageEditPreview,
} from "@/shared/image-crop-dialog";
import { ImageUploadErrorBanner } from "@/shared/image-upload-error-banner";
import { scopedMediaUrl } from "@/shared/media-thumbnail-cache-url";
import { ProfileBannerHeader } from "@/shared/profile-banner-header";
import { SettingsPanel, SettingsPanelHeading } from "@/shared/settings-shell";
import {
  SPACE_BANNER_ASPECT_RATIO,
  SPACE_BANNER_DEFAULT_CROP,
  SPACE_BANNER_MAX_ZOOM,
  SPACE_BANNER_MIN_ZOOM,
} from "@/shared/space-banner";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { defaultSpacePermissions } from "../../model/space-settings";

function focusSpaceProfileField(button: HTMLButtonElement) {
  const editor = button.closest("[data-room-profile-editor]");
  const field =
    editor?.querySelector<HTMLElement>(
      "input:not([type=file]):not(:disabled), textarea:not(:disabled)",
    )
    ?? editor?.querySelector<HTMLElement>("button:not(:disabled)");
  field?.focus({ preventScroll: true });
}

export function SpaceGeneralSettings({
  space,
  settings,
  heroColor,
  onClose,
  onReloadSettings,
}: {
  space: SpaceSummary;
  settings: SpaceSettingsState | null;
  heroColor: string;
  onClose: () => void;
  onReloadSettings: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const nameInputId = useId();
  const topicInputId = useId();
  const [nameDraft, setName] = useState<string | null>(null);
  const name = nameDraft ?? space.display_name;
  const [topicDraft, setTopic] = useState<string | null>(null);
  const topic = topicDraft ?? space.topic ?? "";
  const [avatarCropFile, setAvatarCropFile] = useState<File | null>(null);
  const [avatarEdit, setAvatarEdit] = useState<PendingAvatarEdit | null>(null);
  const [bannerCropFile, setBannerCropFile] = useState<File | null>(null);
  const [bannerEdit, setBannerEdit] = useState<PendingAvatarEdit | null>(null);
  const [removeAvatar, setRemoveAvatar] = useState(false);
  const [removeBanner, setRemoveBanner] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isLeaving, setIsLeaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [metadataBypassTarget, setMetadataBypassTarget] = useState<"avatar" | "banner" | null>(null);
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const bannerInputRef = useRef<HTMLInputElement>(null);
  const pendingFilesRef = useRef<{
    avatarCrop: File | null;
    avatar: File | null;
    bannerCrop: File | null;
    banner: File | null;
  }>({
    avatarCrop: null,
    avatar: null,
    bannerCrop: null,
    banner: null,
  });
  pendingFilesRef.current = {
    avatarCrop: avatarCropFile,
    avatar: avatarEdit?.file ?? null,
    bannerCrop: bannerCropFile,
    banner: bannerEdit?.file ?? null,
  };
  useEffect(() => () => {
    const files = new Set<File>();
    const { avatarCrop, avatar, bannerCrop, banner } = pendingFilesRef.current;
    if (avatarCrop) files.add(avatarCrop);
    if (avatar) files.add(avatar);
    if (bannerCrop) files.add(bannerCrop);
    if (banner) files.add(banner);
    for (const file of files) {
      discardUploadGrant(file);
    }
  }, []);

  const fetchRooms = useRoomStore((s) => s.fetchRooms);
  const setActiveRoom = useRoomStore((s) => s.setActiveRoom);
  const fetchSpaces = useSpaceStore((s) => s.fetchSpaces);
  const setActiveSpace = useSpaceStore((s) => s.setActiveSpace);

  const permissions = settings?.permissions ?? defaultSpacePermissions;
  const canEditName = permissions.can_edit_name;
  const canEditTopic = permissions.can_edit_topic;
  const canEditAvatar = permissions.can_edit_avatar;
  const busy = isSaving || isLeaving;

  const avatarSrc = removeAvatar ? null : space.avatar_url;
  const currentBanner = removeBanner
    ? null
    : scopedMediaUrl(space.client_id, space.banner_url) ?? null;

  const trimmedName = name.trim();
  const trimmedTopic = topic.trim();
  const effectiveDisplayName = trimmedName || space.display_name;
  const canonicalAlias = settings ? settings.canonical_alias : roomCanonicalAlias(space);
  const trimmedSavedName = space.display_name.trim();
  const trimmedSavedTopic = (space.topic ?? "").trim();
  const nameDirty = trimmedName !== trimmedSavedName;
  const topicDirty = trimmedTopic !== trimmedSavedTopic;
  const isMediaDirty = Boolean(avatarEdit || bannerEdit || removeAvatar || removeBanner);
  const isDirty = nameDirty || topicDirty || isMediaDirty;
  const canSave =
    (nameDirty && canEditName)
    || (topicDirty && canEditTopic)
    || (isMediaDirty && canEditAvatar);
  const hasDisplayedAvatar = Boolean(avatarEdit || (space.avatar_url && !removeAvatar));
  const hasDisplayedBanner = Boolean(bannerEdit || (space.banner_url && !removeBanner));

  const changeAvatarLabel = t("spaceSettings.general.avatar.change", {
    defaultValue: "Change avatar",
  });
  const changeBannerLabel = t("spaceSettings.general.banner.clickToChange", {
    defaultValue: "Change banner",
  });

  const handleSelectAvatarCropFile = (file: File | null) => {
    if (avatarCropFile && avatarCropFile !== file) {
      discardUploadGrant(avatarCropFile);
    }
    setAvatarCropFile(file);
  };

  const handleSelectBannerCropFile = (file: File | null) => {
    if (bannerCropFile && bannerCropFile !== file) {
      discardUploadGrant(bannerCropFile);
    }
    setBannerCropFile(file);
  };

  const handleSave = async (options?: { skipMetadataStrippingTarget?: "avatar" | "banner" }) => {
    if (!trimmedName) {
      setMetadataBypassTarget(null);
      setError(t("spaceSettings.general.errors.emptyName", { defaultValue: "Space name cannot be empty." }));
      return;
    }

    setIsSaving(true);
    setError(null);
    setMetadataBypassTarget(null);
    let uploadingTarget: "avatar" | "banner" | null = null;
    try {
      if (canEditName && trimmedName !== trimmedSavedName) {
        await roomBridge.setRoomName(space.client_id, space.space_id, trimmedName);
      }
      if (canEditTopic && trimmedTopic !== trimmedSavedTopic) {
        await roomBridge.setRoomTopic(space.client_id, space.space_id, trimmedTopic);
      }
      if (canEditAvatar && avatarEdit) {
        uploadingTarget = "avatar";
        const avatarSaveOptions = options?.skipMetadataStrippingTarget === "avatar"
          ? { skipMetadataStripping: true }
          : undefined;
        await savePendingAvatar(
          {
            kind: "space",
            clientId: space.client_id,
            spaceId: space.space_id,
          },
          avatarEdit,
          avatarSaveOptions,
        );
        setAvatarEdit(null);
        setRemoveAvatar(false);
        uploadingTarget = null;
      } else if (canEditAvatar && removeAvatar) {
        await spaceBridge.setSpaceAvatar(space.client_id, space.space_id, null, null);
        setRemoveAvatar(false);
      }
      if (canEditAvatar && bannerEdit) {
        uploadingTarget = "banner";
        const bannerSaveOptions = options?.skipMetadataStrippingTarget === "banner"
          ? { skipMetadataStripping: true }
          : undefined;
        await savePendingAvatar(
          {
            kind: "space-banner",
            clientId: space.client_id,
            spaceId: space.space_id,
          },
          bannerEdit,
          bannerSaveOptions,
        );
        setBannerEdit(null);
        setRemoveBanner(false);
        uploadingTarget = null;
      } else if (canEditAvatar && removeBanner) {
        await spaceBridge.setSpaceBanner(space.client_id, space.space_id, null, null);
        setRemoveBanner(false);
      }
      await fetchSpaces(space.client_id);
      await onReloadSettings();
      setName(null);
      setTopic(null);
    } catch (e) {
      const canBypass = uploadingTarget !== null
        && options?.skipMetadataStrippingTarget !== uploadingTarget
        && e instanceof CoreCommandError
        && canBypassImageMetadataStripping(e.code);
      setMetadataBypassTarget(canBypass ? uploadingTarget : null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsSaving(false);
    }
  };

  const handleCancel = () => {
    const files = new Set<File>();
    if (avatarCropFile) files.add(avatarCropFile);
    if (avatarEdit) files.add(avatarEdit.file);
    if (bannerCropFile) files.add(bannerCropFile);
    if (bannerEdit) files.add(bannerEdit.file);
    for (const file of files) {
      discardUploadGrant(file);
    }
    setName(null);
    setTopic(null);
    setAvatarCropFile(null);
    setAvatarEdit(null);
    setBannerCropFile(null);
    setBannerEdit(null);
    setMetadataBypassTarget(null);
    setRemoveAvatar(false);
    setRemoveBanner(false);
    setError(null);
  };

  const handleRemoveAvatar = () => {
    if (avatarEdit) discardUploadGrant(avatarEdit.file);
    if (avatarEdit && !space.avatar_url) {
      setAvatarEdit(null);
      setRemoveAvatar(false);
    } else {
      setAvatarEdit(null);
      setRemoveAvatar(true);
    }
    setMetadataBypassTarget(null);
    setError(null);
  };

  const handleRemoveBanner = () => {
    if (bannerEdit) discardUploadGrant(bannerEdit.file);
    if (bannerEdit && !space.banner_url) {
      setBannerEdit(null);
      setRemoveBanner(false);
    } else {
      setBannerEdit(null);
      setRemoveBanner(true);
    }
    setMetadataBypassTarget(null);
    setError(null);
  };

  const handleLeaveSpace = async () => {
    setIsLeaving(true);
    setMetadataBypassTarget(null);
    setError(null);
    try {
      await roomBridge.leaveRoom(space.client_id, space.space_id);
      setActiveRoom(null);
      setActiveSpace(null);
      await fetchRooms(space.client_id);
      await fetchSpaces(space.client_id);
      onClose();
    } catch (e) {
      setMetadataBypassTarget(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsLeaving(false);
    }
  };

  const handlePickerError = (message: string) => {
    setMetadataBypassTarget(null);
    setError(message);
  };

  const canSendAnyway = canEditAvatar
    && (
      (metadataBypassTarget === "avatar" && Boolean(avatarEdit))
      || (metadataBypassTarget === "banner" && Boolean(bannerEdit))
    );

  const avatarTrigger = (
    <AvatarUploadTrigger
      onClick={() => avatarInputRef.current?.click()}
      disabled={!canEditAvatar || busy}
      shapeClassName="rounded-[36%]"
      className={cn(
        "h-16 w-16 bg-popover ring-[3px] ring-popover hover:bg-popover",
        !canEditAvatar && !busy && "disabled:opacity-100",
      )}
      aria-label={changeAvatarLabel}
      overlay={<Upload className="size-5 text-white" />}
      overlayContentClassName="h-full w-full rounded-[36%] bg-black/40 p-0 shadow-none"
    >
      {avatarEdit ? (
        <AvatarEditPreview
          aria-label={effectiveDisplayName}
          className="h-full w-full rounded-[36%] bg-popover"
          edit={avatarEdit}
        />
      ) : (
        <Avatar
          src={avatarSrc}
          fallback={effectiveDisplayName}
          fallbackColor={heroColor}
          alt={effectiveDisplayName}
          clientId={space.client_id}
          size="3xl"
          shape="square"
          className="flex h-full w-full rounded-[36%] bg-popover after:hidden"
        />
      )}
    </AvatarUploadTrigger>
  );

  return (
    <div className="min-w-0 space-y-10">
      <SettingsPanel
        heading={(
          <SettingsPanelHeading
            title={t("spaceSettings.cards.general.title", { defaultValue: "Space profile" })}
            description={t("spaceSettings.cards.general.description", {
              defaultValue: "Change the space name, topic, avatar, and banner.",
            })}
          />
        )}
      >
        <div
          className="grid min-w-0 items-start gap-6 @[42rem]/settings-main:grid-cols-[19rem_minmax(0,1fr)] @[42rem]/settings-main:items-stretch"
          data-room-profile-editor
          data-testid="space-profile-grid"
        >
          <div className="flex w-full max-w-[19rem] flex-col">
            <div
              className="flex flex-1 flex-col overflow-hidden rounded-xl border border-border bg-popover shadow-sm"
              data-testid="space-card-preview"
            >
              <ProfileBannerHeader
                accentColor={heroColor}
                hasBanner={hasDisplayedBanner}
                compactWhenEmpty
                staticSrc={bannerEdit ? null : currentBanner}
                staticAlt={t("spaceSettings.general.banner.preview", {
                  defaultValue: "Space banner preview",
                })}
                staticLoaded
                overlay={(
                  <>
                    <Button
                      type="button"
                      variant="ghost"
                      size="inline"
                      onClick={() => bannerInputRef.current?.click()}
                      disabled={!canEditAvatar || busy}
                      aria-label={changeBannerLabel}
                      className={cn(
                        "group absolute inset-0 z-0 flex h-full w-full items-center justify-center rounded-none bg-black/0 text-white hover:bg-black/45 hover:text-white focus-visible:bg-black/45 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-100",
                        hasDisplayedBanner ? "px-3" : "pl-[5.5rem] pr-3",
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className="pointer-events-none inline-flex items-center justify-center gap-1.5 rounded-md bg-black/70 px-2.5 py-1 text-xs font-medium text-white opacity-0 shadow-sm transition-none group-hover:opacity-100 group-focus-visible:opacity-100"
                      >
                        <ImagePlus className="size-3.5" />
                        {changeBannerLabel}
                      </span>
                    </Button>
                    <div className="absolute -bottom-8 left-4 z-10 flex rounded-[36%] bg-popover">
                      {canEditAvatar ? (
                        <SimpleTooltip content={changeAvatarLabel}>
                          {avatarTrigger}
                        </SimpleTooltip>
                      ) : avatarTrigger}
                    </div>
                  </>
                )}
              >
                {bannerEdit ? (
                  <ImageEditPreview
                    aria-label={t("spaceSettings.general.banner.preview", {
                      defaultValue: "Space banner preview",
                    })}
                    aspectRatio={SPACE_BANNER_ASPECT_RATIO}
                    className="h-full w-full"
                    edit={bannerEdit}
                  />
                ) : null}
              </ProfileBannerHeader>

              <div className="flex-1 px-4 pb-4 pt-10">
                <div className="flex min-w-0 items-center gap-1.5">
                  <p className="min-w-0 truncate text-base font-semibold leading-tight text-foreground">
                    {effectiveDisplayName}
                  </p>
                </div>
                {canonicalAlias && (
                  <p className="mt-0.5 truncate text-xs text-muted-foreground" title={canonicalAlias}>
                    {canonicalAlias}
                  </p>
                )}

                {trimmedTopic && (
                  <p className="mt-2 whitespace-pre-line break-words border-t border-border pt-2 text-xs leading-relaxed text-foreground/80 line-clamp-4">
                    {topic}
                  </p>
                )}
              </div>
            </div>
          </div>

          <div className="flex min-w-0 flex-col gap-5">
            <div className="flex flex-col gap-2">
              <Label htmlFor={nameInputId}>
                {t("roomProfile.name", { defaultValue: "Name" })}
              </Label>
              <Input
                id={nameInputId}
                value={name}
                disabled={!canEditName || busy}
                onChange={(event) => setName(event.target.value)}
              />
            </div>

            <div className="flex min-h-0 flex-1 flex-col gap-2">
              <Label htmlFor={topicInputId}>
                {t("roomProfile.topic", { defaultValue: "Topic" })}
              </Label>
              <Textarea
                id={topicInputId}
                className="min-h-[96px] min-w-0 flex-1 resize-y wrap-anywhere"
                rows={4}
                value={topic}
                disabled={!canEditTopic || busy}
                onChange={(event) => setTopic(event.target.value)}
              />
            </div>
          </div>

          {(avatarEdit || removeAvatar || bannerEdit || removeBanner) && (
            <div className="space-y-1 @[42rem]/settings-main:col-span-2">
              {(avatarEdit || removeAvatar) && (
                <p className="wrap-anywhere text-xs text-muted-foreground">
                  {avatarEdit
                    ? t("spaceSettings.general.avatar.selected", {
                        defaultValue: "Selected: {{name}}",
                        name: avatarEdit.name,
                      })
                    : t("spaceSettings.general.avatar.markedForRemoval", {
                        defaultValue: "Avatar will be removed.",
                      })}
                </p>
              )}
              {(bannerEdit || removeBanner) && (
                <p className="wrap-anywhere text-xs text-muted-foreground">
                  {bannerEdit
                    ? t("spaceSettings.general.banner.selected", {
                        defaultValue: "Selected: {{name}}",
                        name: bannerEdit.name,
                      })
                    : t("spaceSettings.general.banner.markedForRemoval", {
                        defaultValue: "Banner will be removed.",
                      })}
                </p>
              )}
            </div>
          )}

          <div
            className="flex flex-wrap items-center gap-2 border-t border-border/70 pt-4 @[42rem]/settings-main:col-span-2"
            data-testid="space-profile-actions"
          >
            <Button
              type="button"
              disabled={!canSave || busy}
              onClick={(event) => {
                const button = event.currentTarget;
                void handleSave().finally(() => requestAnimationFrame(() => {
                  if (
                    !button.isConnected
                    || (document.activeElement !== document.body && document.activeElement !== button)
                  ) {
                    return;
                  }
                  if (button.disabled) focusSpaceProfileField(button);
                  else button.focus({ preventScroll: true });
                }));
              }}
            >
              {isSaving ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {t("common.status.saving", { defaultValue: "Saving…" })}
                </>
              ) : (
                t("common.actions.saveChanges", { defaultValue: "Save changes" })
              )}
            </Button>
            <Button
              type="button"
              variant="destructive-outline"
              disabled={!canEditAvatar || busy || !hasDisplayedAvatar}
              onClick={handleRemoveAvatar}
            >
              {t("spaceSettings.general.avatar.remove", { defaultValue: "Remove avatar" })}
            </Button>
            <Button
              type="button"
              variant="destructive-outline"
              disabled={!canEditAvatar || busy || !hasDisplayedBanner}
              onClick={handleRemoveBanner}
            >
              {t("spaceSettings.general.banner.remove", { defaultValue: "Remove banner" })}
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={!isDirty || busy}
              onClick={(event) => {
                handleCancel();
                focusSpaceProfileField(event.currentTarget);
              }}
            >
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </Button>
          </div>
        </div>

        <Input
          ref={avatarInputRef}
          key={JSON.stringify([space.client_id, space.space_id])}
          type="file"
          onClick={event => openUploadPicker(event, "avatar", files => handleSelectAvatarCropFile(files[0] ?? null), handlePickerError)}
          accept="image/jpeg,image/png,image/gif,image/webp"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0] ?? null;
            if (file) handleSelectAvatarCropFile(file);
            event.currentTarget.value = "";
          }}
        />
        <Input
          ref={bannerInputRef}
          key={JSON.stringify([space.client_id, space.space_id, "banner"])}
          type="file"
          onClick={event => openUploadPicker(event, "avatar", files => handleSelectBannerCropFile(files[0] ?? null), handlePickerError)}
          accept="image/jpeg,image/png,image/gif,image/webp"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0] ?? null;
            if (file) handleSelectBannerCropFile(file);
            event.currentTarget.value = "";
          }}
        />
        <AvatarCropDialog
          file={avatarCropFile}
          shape="square"
          title={t("spaceSettings.general.avatar.cropTitle", { defaultValue: "Position avatar" })}
          description={t("spaceSettings.general.avatar.cropDescription", {
            defaultValue: "Choose the part of the image to use as the space avatar.",
          })}
          confirmLabel={t("spaceSettings.general.avatar.applyCrop", { defaultValue: "Apply crop" })}
          onCancel={() => {
            if (avatarCropFile) discardUploadGrant(avatarCropFile);
            setAvatarCropFile(null);
          }}
          onConfirm={(upload) => {
            if (avatarEdit && avatarEdit.file !== upload.file) {
              discardUploadGrant(avatarEdit.file);
            }
            setAvatarEdit(upload);
            setAvatarCropFile(null);
            setRemoveAvatar(false);
            setMetadataBypassTarget(null);
            setError(null);
          }}
        />
        <ImageCropDialog
          file={bannerCropFile}
          aspectRatio={SPACE_BANNER_ASPECT_RATIO}
          defaultCrop={SPACE_BANNER_DEFAULT_CROP}
          minZoom={SPACE_BANNER_MIN_ZOOM}
          maxZoom={SPACE_BANNER_MAX_ZOOM}
          dialogClassName="max-w-lg p-0"
          frameClassName="aspect-[5/2] w-full rounded-xl"
          title={t("spaceSettings.general.banner.cropTitle", { defaultValue: "Position space banner" })}
          description={t("spaceSettings.general.banner.cropDescription", {
            defaultValue: "Choose the part of the image to use as the space banner.",
          })}
          confirmLabel={t("spaceSettings.general.avatar.applyCrop", { defaultValue: "Apply crop" })}
          onCancel={() => {
            if (bannerCropFile) discardUploadGrant(bannerCropFile);
            setBannerCropFile(null);
          }}
          onConfirm={(upload) => {
            if (bannerEdit && bannerEdit.file !== upload.file) {
              discardUploadGrant(bannerEdit.file);
            }
            setBannerEdit(upload);
            setBannerCropFile(null);
            setRemoveBanner(false);
            setMetadataBypassTarget(null);
            setError(null);
          }}
        />

        <ImageUploadErrorBanner
          error={error}
          canSendAnyway={canSendAnyway}
          disabled={busy}
          onSendAnyway={() => {
            if (metadataBypassTarget) {
              void handleSave({ skipMetadataStrippingTarget: metadataBypassTarget });
            }
          }}
        />
      </SettingsPanel>

      <SettingsPanel
        heading={(
          <SettingsPanelHeading
            title={t("spaceSettings.leave.title", { defaultValue: "Leave Space" })}
            description={t("spaceSettings.leave.description", {
              defaultValue: "Leave this space and remove it from the current space list.",
            })}
          />
        )}
      >
        <Button
          type="button"
          variant="destructive-outline"
          onClick={() => void handleLeaveSpace()}
          disabled={busy}
        >
          <DoorOpen className="h-4 w-4" />
          {isLeaving
            ? t("spaceSettings.leave.leaving", { defaultValue: "Leaving..." })
            : t("spaceSettings.leave.action", { defaultValue: "Leave Space" })}
        </Button>
      </SettingsPanel>
    </div>
  );
}
