import { useEffect, useRef, useState } from "react";
import { DoorOpen, Trash2, Upload } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Avatar } from "@/components/ui/avatar";
import { scopedMediaUrl } from "@/shared/media-thumbnail-cache-url";
import { Button } from "@/components/ui/button";
import { CoreCommandError } from "@/core/bridge/common";
import { canBypassImageMetadataStripping } from "@/core/bridge/image-preparation-errors";
import * as roomBridge from "@/core/bridge/rooms";
import * as spaceBridge from "@/core/bridge/spaces";
import { discardUploadGrant, openUploadPicker } from "@/core/platform/upload-files";
import type { SpaceSettingsState, SpaceSummary } from "@/core/types";
import {
  AvatarCropDialog,
  AvatarEditPreview,
} from "@/shared/avatar-crop-dialog";
import { AvatarUploadTrigger } from "@/shared/avatar-upload-trigger";
import {
  savePendingAvatar,
  type PendingAvatarEdit,
} from "@/shared/avatar-image-service";
import { ImageUploadErrorBanner } from "@/shared/image-upload-error-banner";
import type { ImageCrop } from "@/shared/image-encoding";
import { RoomProfileActions, RoomProfileFields } from "@/shared/room-profile-fields";
import { SettingsSubsection } from "@/shared/settings-shell";
import { SPACE_BANNER_DEFAULT_CROP } from "@/shared/space-banner";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { defaultSpacePermissions } from "../../model/space-settings";
import { SpaceBannerCropField } from "./space-banner-crop-field";
import { useObjectUrl } from "./space-settings-shared";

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
  const [nameDraft, setName] = useState<string | null>(null);
  const name = nameDraft ?? space.display_name;
  const [topicDraft, setTopic] = useState<string | null>(null);
  const topic = topicDraft ?? space.topic ?? "";
  const [avatarCropFile, setAvatarCropFile] = useState<File | null>(null);
  const [avatarEdit, setAvatarEdit] = useState<PendingAvatarEdit | null>(null);
  const [bannerFile, setBannerFile] = useState<File | null>(null);
  const [bannerCrop, setBannerCrop] = useState<ImageCrop>({ ...SPACE_BANNER_DEFAULT_CROP });
  const [removeAvatar, setRemoveAvatar] = useState(false);
  const [removeBanner, setRemoveBanner] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isLeaving, setIsLeaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [metadataBypassTarget, setMetadataBypassTarget] = useState<"avatar" | "banner" | null>(null);
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const pendingFilesRef = useRef<{ avatarCrop: File | null; avatar: File | null; banner: File | null }>({
    avatarCrop: null,
    avatar: null,
    banner: null,
  });
  pendingFilesRef.current = {
    avatarCrop: avatarCropFile,
    avatar: avatarEdit?.file ?? null,
    banner: bannerFile,
  };
  useEffect(() => () => {
    const { avatarCrop, avatar, banner } = pendingFilesRef.current;
    if (avatarCrop) discardUploadGrant(avatarCrop);
    if (avatar) discardUploadGrant(avatar);
    if (banner) discardUploadGrant(banner);
  }, []);
  const fetchRooms = useRoomStore((s) => s.fetchRooms);
  const setActiveRoom = useRoomStore((s) => s.setActiveRoom);
  const fetchSpaces = useSpaceStore((s) => s.fetchSpaces);
  const setActiveSpace = useSpaceStore((s) => s.setActiveSpace);
  const permissions = settings?.permissions ?? defaultSpacePermissions;
  const bannerPreviewUrl = useObjectUrl(bannerFile);
  const avatarSrc = removeAvatar ? null : space.avatar_url;
  const bannerSrc = bannerPreviewUrl ?? (removeBanner ? null : scopedMediaUrl(space.client_id, space.banner_url) ?? null);

  const trimmedName = name.trim();
  const trimmedTopic = topic.trim();
  const nameDirty = trimmedName !== space.display_name;
  const topicDirty = trimmedTopic !== (space.topic ?? "");
  const isMediaDirty = Boolean(avatarEdit || bannerFile || removeAvatar || removeBanner);
  const isDirty = nameDirty || topicDirty || isMediaDirty;
  const canSave =
    (nameDirty && permissions.can_edit_name) || (topicDirty && permissions.can_edit_topic) ||
    (isMediaDirty && permissions.can_edit_avatar);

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
      if (permissions.can_edit_name && trimmedName !== space.display_name) {
        await roomBridge.setRoomName(space.client_id, space.space_id, trimmedName);
      }
      if (permissions.can_edit_topic && trimmedTopic !== (space.topic ?? "")) {
        await roomBridge.setRoomTopic(space.client_id, space.space_id, trimmedTopic);
      }
      if (permissions.can_edit_avatar && avatarEdit) {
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
      } else if (permissions.can_edit_avatar && removeAvatar) {
        await spaceBridge.setSpaceAvatar(space.client_id, space.space_id, null, null);
        setRemoveAvatar(false);
      }
      if (permissions.can_edit_avatar && bannerFile) {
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
          {
            crop: bannerCrop,
            file: bannerFile,
            name: bannerFile.name,
          },
          bannerSaveOptions,
        );
        setBannerFile(null);
        setBannerCrop({ ...SPACE_BANNER_DEFAULT_CROP });
        setRemoveBanner(false);
        uploadingTarget = null;
      } else if (permissions.can_edit_avatar && removeBanner) {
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
    if (avatarCropFile) discardUploadGrant(avatarCropFile);
    if (avatarEdit) discardUploadGrant(avatarEdit.file);
    if (bannerFile) discardUploadGrant(bannerFile);
    setName(null);
    setTopic(null);
    setAvatarCropFile(null);
    setAvatarEdit(null);
    setMetadataBypassTarget(null);
    setBannerFile(null);
    setBannerCrop({ ...SPACE_BANNER_DEFAULT_CROP });
    setRemoveAvatar(false);
    setRemoveBanner(false);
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

  const canSendAnyway = permissions.can_edit_avatar
    && (
      (metadataBypassTarget === "avatar" && Boolean(avatarEdit))
      || (metadataBypassTarget === "banner" && Boolean(bannerFile))
    );

  return (
    <div className="min-w-0 space-y-10">
      <div className="min-w-0 space-y-8" data-room-profile-editor>
        <RoomProfileFields
          name={name}
          topic={topic}
          canEditName={permissions.can_edit_name && !isSaving && !isLeaving}
          canEditTopic={permissions.can_edit_topic && !isSaving && !isLeaving}
          onNameChange={setName}
          onTopicChange={setTopic}
        />

        <section className="space-y-3">
          <h4 className="text-lg font-semibold text-foreground">
            {t("roomProfile.avatar", { defaultValue: "Avatar" })}
          </h4>
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <input
              ref={avatarInputRef}
              key={JSON.stringify([space.client_id, space.space_id])}
              type="file"
              onClick={event => openUploadPicker(event, "avatar", files => setAvatarCropFile(files[0] ?? null), handlePickerError)}
              accept="image/jpeg,image/png,image/gif,image/webp"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0] ?? null;
                if (file) setAvatarCropFile(file);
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
            <AvatarUploadTrigger
              onClick={() => avatarInputRef.current?.click()}
              disabled={!permissions.can_edit_avatar || isSaving || isLeaving}
              shapeClassName="rounded-[36%]"
              aria-label={t("spaceSettings.general.avatar.upload", { defaultValue: "Upload avatar" })}
              overlay={(
                <>
                  <Upload className="h-3.5 w-3.5" />
                  {t("spaceSettings.general.avatar.change", { defaultValue: "Change" })}
                </>
              )}
            >
              {avatarEdit ? (
                <AvatarEditPreview
                  aria-label={space.display_name}
                  className="size-28 rounded-[36%] shadow-sm ring-1 ring-border"
                  edit={avatarEdit}
                />
              ) : (
                <Avatar
                  src={avatarSrc}
                  fallback={space.display_name}
                  fallbackColor={heroColor}
                  alt={space.display_name}
                  clientId={space.client_id}
                  size="6xl"
                  shape="square"
                  className="rounded-[36%] shadow-sm ring-1 ring-border"
                />
              )}
            </AvatarUploadTrigger>
            <Button
              type="button"
              variant="destructive-ghost"
              size="sm"
              onClick={() => {
                if (avatarEdit) discardUploadGrant(avatarEdit.file);
                setAvatarEdit(null);
                setRemoveAvatar(true);
                setMetadataBypassTarget(null);
                setError(null);
              }}
              disabled={!permissions.can_edit_avatar || isSaving || isLeaving || (!space.avatar_url && !avatarEdit)}
            >
              <Trash2 className="h-4 w-4" />
              {t("spaceSettings.general.avatar.remove", { defaultValue: "Remove" })}
            </Button>
          </div>
          {(avatarEdit || removeAvatar) && (
            <p className="wrap-anywhere text-sm text-muted-foreground">
              {avatarEdit
                ? t("spaceSettings.general.avatar.selected", {
                    defaultValue: "Selected: {{name}}",
                    name: avatarEdit.name,
                  })
                : t("spaceSettings.general.avatar.markedForRemoval", { defaultValue: "Avatar will be removed." })}
            </p>
          )}
        </section>

        <SpaceBannerCropField
          bannerFile={bannerFile}
          bannerSrc={bannerSrc}
          canRemove={Boolean(space.banner_url || bannerFile)}
          crop={bannerCrop}
          disabled={!permissions.can_edit_avatar || isSaving || isLeaving}
          heroColor={heroColor}
          markedForRemoval={removeBanner}
          pickerKey={JSON.stringify([space.client_id, space.space_id, "banner"])}
          onCropChange={setBannerCrop}
          onPickerError={handlePickerError}
          onRemove={() => {
            if (bannerFile) discardUploadGrant(bannerFile);
            setBannerFile(null);
            setBannerCrop({ ...SPACE_BANNER_DEFAULT_CROP });
            setRemoveBanner(true);
            setMetadataBypassTarget(null);
            setError(null);
          }}
          onSelectFile={(file) => {
            if (bannerFile && bannerFile !== file) discardUploadGrant(bannerFile);
            setBannerFile(file);
            setBannerCrop({ ...SPACE_BANNER_DEFAULT_CROP });
            setRemoveBanner(false);
            setMetadataBypassTarget(null);
            setError(null);
          }}
        />

        <ImageUploadErrorBanner
          error={error}
          canSendAnyway={canSendAnyway}
          disabled={isSaving || isLeaving}
          onSendAnyway={() => {
            if (metadataBypassTarget) {
              void handleSave({ skipMetadataStrippingTarget: metadataBypassTarget });
            }
          }}
        />
        <RoomProfileActions
          dirty={isDirty}
          canSave={canSave}
          saving={isSaving}
          busy={isSaving || isLeaving}
          onCancel={handleCancel}
          onSave={() => handleSave()}
        />
      </div>

      <SettingsSubsection
        divided
        title={t("spaceSettings.leave.title", { defaultValue: "Leave Space" })}
        description={t("spaceSettings.leave.description", {
          defaultValue: "Leave this space and remove it from the current space list.",
        })}
        action={(
          <Button
            type="button"
            variant="destructive-outline"
            onClick={() => void handleLeaveSpace()}
            disabled={isLeaving || isSaving}
          >
            <DoorOpen className="h-4 w-4" />
            {isLeaving
              ? t("spaceSettings.leave.leaving", { defaultValue: "Leaving..." })
              : t("spaceSettings.leave.action", { defaultValue: "Leave Space" })}
          </Button>
        )}
      />
    </div>
  );
}
