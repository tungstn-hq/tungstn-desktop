import { openUploadPicker } from "@/core/platform/upload-files";
import { useId, useRef, useState } from "react";
import { DoorOpen, Loader2, Upload } from "lucide-react";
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
import type { Permissions, RoomSummary } from "@/core/types";
import { roomCanonicalAlias } from "@/lib/matrix-address";
import { cn } from "@/lib/utils";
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
import { ProfileBannerHeader } from "@/shared/profile-banner-header";
import { SettingsPanel, SettingsPanelHeading } from "@/shared/settings-shell";
import { colorFor } from "@/shared/user-presentation";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";

function focusRoomProfileField(button: HTMLButtonElement) {
  const editor = button.closest("[data-room-profile-editor]");
  const field =
    editor?.querySelector<HTMLElement>(
      "input:not([type=file]):not(:disabled), textarea:not(:disabled)",
    )
    ?? editor?.querySelector<HTMLElement>("button:not(:disabled)");
  field?.focus({ preventScroll: true });
}

export function RoomGeneralSettings({
  onClose,
  onReloadPermissions,
  permissions,
  room,
}: {
  onClose: () => void;
  onReloadPermissions: () => Promise<void>;
  permissions: Permissions | null;
  room: RoomSummary;
}) {
  const { t } = useTranslation();
  const nameInputId = useId();
  const topicInputId = useId();
  const [nameDraft, setName] = useState<string | null>(null);
  const name = nameDraft ?? room.display_name;
  const [topicDraft, setTopic] = useState<string | null>(null);
  const topic = topicDraft ?? room.topic ?? "";
  const [avatarCropFile, setAvatarCropFile] = useState<File | null>(null);
  const [avatarEdit, setAvatarEdit] = useState<PendingAvatarEdit | null>(null);
  const [removeAvatar, setRemoveAvatar] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isLeaving, setIsLeaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [canSendWithoutStripping, setCanSendWithoutStripping] = useState(false);
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const fetchRooms = useRoomStore((s) => s.fetchRooms);
  const setActiveRoom = useRoomStore((s) => s.setActiveRoom);
  const fetchSpaces = useSpaceStore((s) => s.fetchSpaces);

  const avatarSrc = removeAvatar ? null : room.avatar_url;
  const canEditName = permissions?.can_edit_name ?? false;
  const canEditTopic = permissions?.can_edit_topic ?? false;
  const canEditAvatar = permissions?.can_edit_avatar ?? false;
  const busy = isSaving || isLeaving;

  const trimmedName = name.trim();
  const trimmedTopic = topic.trim();
  const effectiveDisplayName = trimmedName || room.display_name;
  const canonicalAlias = roomCanonicalAlias(room);
  const accentColor = colorFor(room.room_id);
  const trimmedSavedName = room.display_name.trim();
  const trimmedSavedTopic = (room.topic ?? "").trim();
  const nameDirty = trimmedName !== trimmedSavedName;
  const topicDirty = trimmedTopic !== trimmedSavedTopic;
  const avatarDirty = Boolean(avatarEdit || removeAvatar);
  const isDirty = nameDirty || topicDirty || avatarDirty;
  const canSave = (nameDirty && canEditName) || (topicDirty && canEditTopic) || (avatarDirty && canEditAvatar);
  const hasDisplayedAvatar = Boolean(avatarEdit || (room.avatar_url && !removeAvatar));

  const changeAvatarLabel = t("roomSettings.general.avatar.change", {
    defaultValue: "Change avatar",
  });

  const handleSave = async (options?: { skipMetadataStripping?: boolean }) => {
    if (!trimmedName) {
      setCanSendWithoutStripping(false);
      setError(t("roomSettings.general.errors.emptyName", { defaultValue: "Room name cannot be empty." }));
      return;
    }

    setIsSaving(true);
    setError(null);
    setCanSendWithoutStripping(false);
    let uploadingAvatar = false;
    try {
      if (canEditName && trimmedName !== trimmedSavedName) {
        await roomBridge.setRoomName(room.client_id, room.room_id, trimmedName);
      }
      if (canEditTopic && trimmedTopic !== trimmedSavedTopic) {
        await roomBridge.setRoomTopic(room.client_id, room.room_id, trimmedTopic);
      }
      if (canEditAvatar && avatarEdit) {
        uploadingAvatar = true;
        await savePendingAvatar(
          {
            kind: "room",
            clientId: room.client_id,
            roomId: room.room_id,
          },
          avatarEdit,
          options,
        );
        uploadingAvatar = false;
      } else if (canEditAvatar && removeAvatar) {
        await roomBridge.setRoomAvatar(room.client_id, room.room_id, null, null);
      }
      setAvatarEdit(null);
      setRemoveAvatar(false);
      await fetchRooms(room.client_id);
      await fetchSpaces(room.client_id);
      await onReloadPermissions();
      setName(null);
      setTopic(null);
    } catch (e) {
      setCanSendWithoutStripping(
        uploadingAvatar
        && !options?.skipMetadataStripping
        && e instanceof CoreCommandError
        && canBypassImageMetadataStripping(e.code),
      );
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsSaving(false);
    }
  };

  const handleCancel = () => {
    setName(null);
    setTopic(null);
    setAvatarCropFile(null);
    setAvatarEdit(null);
    setRemoveAvatar(false);
    setCanSendWithoutStripping(false);
    setError(null);
  };

  const handleRemoveAvatar = () => {
    if (avatarEdit && !room.avatar_url) {
      setAvatarEdit(null);
      setRemoveAvatar(false);
    } else {
      setAvatarEdit(null);
      setRemoveAvatar(true);
    }
    setCanSendWithoutStripping(false);
    setError(null);
  };

  const handleLeaveRoom = async () => {
    setIsLeaving(true);
    setCanSendWithoutStripping(false);
    setError(null);
    try {
      await roomBridge.leaveRoom(room.client_id, room.room_id);
      setActiveRoom(null);
      await fetchRooms(room.client_id);
      await fetchSpaces(room.client_id);
      onClose();
    } catch (e) {
      setCanSendWithoutStripping(false);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsLeaving(false);
    }
  };

  const handlePickerError = (message: string) => {
    setCanSendWithoutStripping(false);
    setError(message);
  };

  const avatarTrigger = (
    <AvatarUploadTrigger
      onClick={() => avatarInputRef.current?.click()}
      disabled={!canEditAvatar || busy}
      shapeClassName="rounded-xl"
      className={cn(
        "h-16 w-16 bg-popover ring-[3px] ring-popover hover:bg-popover",
        !canEditAvatar && !busy && "disabled:opacity-100",
      )}
      aria-label={changeAvatarLabel}
      overlay={<Upload className="size-5 text-white" />}
      overlayContentClassName="h-full w-full rounded-xl bg-black/40 p-0 shadow-none"
    >
      {avatarEdit ? (
        <AvatarEditPreview
          aria-label={effectiveDisplayName}
          className="h-full w-full rounded-xl bg-popover"
          edit={avatarEdit}
        />
      ) : (
        <Avatar
          src={avatarSrc}
          fallback={effectiveDisplayName}
          fallbackColor={accentColor}
          alt={effectiveDisplayName}
          clientId={room.client_id}
          size="3xl"
          shape="square"
          className="flex h-full w-full rounded-xl bg-popover after:hidden"
        />
      )}
    </AvatarUploadTrigger>
  );

  return (
    <div className="min-w-0 space-y-10">
      <SettingsPanel
        heading={(
          <SettingsPanelHeading
            title={t("roomSettings.cards.general.title", { defaultValue: "Room profile" })}
            description={t("roomSettings.cards.general.description", {
              defaultValue: "Change the room name, topic, and avatar.",
            })}
          />
        )}
      >
        <div
          className="grid min-w-0 items-start gap-6 @[42rem]/settings-main:grid-cols-[19rem_minmax(0,1fr)] @[42rem]/settings-main:items-stretch"
          data-room-profile-editor
          data-testid="room-profile-grid"
        >
          <div className="flex w-full max-w-[19rem] flex-col">
            <div
              className="flex flex-1 flex-col overflow-hidden rounded-xl border border-border bg-popover shadow-sm"
              data-testid="room-card-preview"
            >
              <ProfileBannerHeader
                accentColor={accentColor}
                hasBanner={false}
                compactWhenEmpty
                overlay={(
                  <div className="absolute -bottom-8 left-4 z-10 flex rounded-xl bg-popover">
                    {canEditAvatar ? (
                      <SimpleTooltip content={changeAvatarLabel}>
                        {avatarTrigger}
                      </SimpleTooltip>
                    ) : avatarTrigger}
                  </div>
                )}
              />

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

          {(avatarEdit || removeAvatar) && (
            <p className="wrap-anywhere text-xs text-muted-foreground @[42rem]/settings-main:col-span-2">
              {avatarEdit
                ? t("roomSettings.general.avatar.selected", {
                    defaultValue: "Selected: {{name}}",
                    name: avatarEdit.name,
                  })
                : t("roomSettings.general.avatar.markedForRemoval", {
                    defaultValue: "Avatar will be removed.",
                  })}
            </p>
          )}

          <div
            className="flex flex-wrap items-center gap-2 border-t border-border/70 pt-4 @[42rem]/settings-main:col-span-2"
            data-testid="room-profile-actions"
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
                  if (button.disabled) focusRoomProfileField(button);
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
              {t("roomSettings.general.avatar.remove", { defaultValue: "Remove avatar" })}
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={!isDirty || busy}
              onClick={(event) => {
                handleCancel();
                focusRoomProfileField(event.currentTarget);
              }}
            >
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </Button>
          </div>
        </div>

        <Input
          ref={avatarInputRef}
          key={JSON.stringify([room.client_id, room.room_id])}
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
          title={t("roomSettings.general.avatar.cropTitle", { defaultValue: "Position avatar" })}
          description={t("roomSettings.general.avatar.cropDescription", {
            defaultValue: "Choose the part of the image to use as the room avatar.",
          })}
          confirmLabel={t("roomSettings.general.avatar.applyCrop", { defaultValue: "Apply crop" })}
          onCancel={() => setAvatarCropFile(null)}
          onConfirm={(upload) => {
            setAvatarEdit(upload);
            setAvatarCropFile(null);
            setRemoveAvatar(false);
            setCanSendWithoutStripping(false);
            setError(null);
          }}
        />

        <ImageUploadErrorBanner
          error={error}
          canSendAnyway={canSendWithoutStripping && Boolean(avatarEdit) && canEditAvatar}
          disabled={busy}
          onSendAnyway={() => void handleSave({ skipMetadataStripping: true })}
        />
      </SettingsPanel>

      <SettingsPanel
        heading={(
          <SettingsPanelHeading
            title={t("roomSettings.leave.title", { defaultValue: "Leave Room" })}
            description={t("roomSettings.leave.description", {
              defaultValue: "Leave this room and remove it from the current chat list.",
            })}
          />
        )}
      >
        <Button
          type="button"
          variant="destructive-outline"
          onClick={handleLeaveRoom}
          disabled={busy}
        >
          <DoorOpen className="h-4 w-4" />
          {isLeaving
            ? t("roomSettings.leave.leaving", { defaultValue: "Leaving..." })
            : t("roomSettings.leave.action", { defaultValue: "Leave Room" })}
        </Button>
      </SettingsPanel>
    </div>
  );
}
