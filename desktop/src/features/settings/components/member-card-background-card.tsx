import { ImagePlus, Loader2, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CoreCommandError } from "@/core/bridge/common";
import { canBypassImageMetadataStripping } from "@/core/bridge/image-preparation-errors";
import * as profileBridge from "@/core/bridge/profile";
import { openUploadPicker } from "@/core/platform/upload-files";
import { StyledUserName } from "@/features/profile";
import { SettingsCard } from "@/features/settings/components/settings-card";
import { settings } from "@/features/settings/model/settings-registry";
import type { ProfileFieldAccess, UserProfile } from "@/generated/bindings";
import { savePendingAvatar, type PendingAvatarEdit } from "@/shared/avatar-image-service";
import { ImageCropDialog, ImageEditPreview } from "@/shared/image-crop-dialog";
import { ImageUploadErrorBanner } from "@/shared/image-upload-error-banner";
import { scopedMediaUrl } from "@/shared/media-thumbnail-cache-url";
import {
  MEMBER_CARD_ACTIVE_RING_CLASS,
  MEMBER_CARD_BG_ASPECT_RATIO,
  MEMBER_CARD_SURFACE_CLASS,
  MemberCardBackgroundMedia,
  MemberCardRowBody,
} from "@/shared/member-card-surface";
import { colorFor } from "@/shared/user-presentation";

interface MemberCardBackgroundCardProps {
  clientId: string;
  profile: UserProfile | null;
  support: ProfileFieldAccess;
  onSaved: () => void;
  onRetry: () => void;
}

export function MemberCardBackgroundCard({
  clientId,
  profile,
  support,
  onSaved,
  onRetry,
}: MemberCardBackgroundCardProps) {
  const { t } = useTranslation();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [cropFile, setCropFile] = useState<File | null>(null);
  const [pendingEdit, setPendingEdit] = useState<PendingAvatarEdit | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isRemoving, setIsRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [canSendWithoutStripping, setCanSendWithoutStripping] = useState(false);
  const [success, setSuccess] = useState(false);

  const editable = support === "editable";
  const savedBackground = profile?.member_card_background ?? null;
  const savedUrl = scopedMediaUrl(clientId, savedBackground?.url);
  const hasBackground = pendingEdit !== null || Boolean(savedBackground);
  const userId = profile?.user_id ?? clientId;
  const displayName = profile?.display_name ?? userId;
  const initial = displayName.slice(0, 1).toUpperCase();

  let supportMessage: string | null = null;
  if (support === "read_only") {
    supportMessage = t("settings.account.memberCardBackground.readOnly", {
      defaultValue: "Your homeserver does not allow editing member list card backgrounds.",
    });
  } else if (support === "unsupported") {
    supportMessage = t("settings.account.memberCardBackground.unsupported", {
      defaultValue: "Your homeserver does not support member list card backgrounds.",
    });
  } else if (support === "unknown") {
    supportMessage = t("settings.account.memberCardBackground.unknown", {
      defaultValue: "Could not check member list card background support on this homeserver.",
    });
  }

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) setCropFile(file);
    event.target.value = "";
  };

  const handleCropConfirm = (edit: PendingAvatarEdit) => {
    setPendingEdit(edit);
    setCropFile(null);
    setError(null);
    setCanSendWithoutStripping(false);
    setSuccess(false);
  };

  const handleSave = async (options?: { skipMetadataStripping?: boolean }) => {
    if (!pendingEdit || !editable) return;
    setError(null);
    setCanSendWithoutStripping(false);
    setSuccess(false);
    setIsSaving(true);
    try {
      await savePendingAvatar({ kind: "member-card-background", clientId }, pendingEdit, options);
      setPendingEdit(null);
      setSuccess(true);
      onSaved();
    } catch (reason) {
      setCanSendWithoutStripping(
        !options?.skipMetadataStripping
        && reason instanceof CoreCommandError
        && canBypassImageMetadataStripping(reason.code),
      );
      setError(
        reason instanceof Error
          ? reason.message
          : t("settings.account.memberCardBackground.errors.saveFailed", {
              defaultValue: "Failed to save member card background",
            }),
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleRemove = async () => {
    if (pendingEdit && !savedBackground) {
      setPendingEdit(null);
      setError(null);
      setCanSendWithoutStripping(false);
      return;
    }
    if (!editable) return;
    setError(null);
    setCanSendWithoutStripping(false);
    setSuccess(false);
    setIsRemoving(true);
    try {
      await profileBridge.removeMemberCardBackground(clientId);
      setPendingEdit(null);
      setSuccess(true);
      onSaved();
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : t("settings.account.memberCardBackground.errors.removeFailed", {
              defaultValue: "Failed to remove member card background",
            }),
      );
    } finally {
      setIsRemoving(false);
    }
  };

  const pendingPreview = pendingEdit ? (
    <ImageEditPreview
      aria-label={t("settings.account.memberCardBackground.previewLabel", {
        defaultValue: "Member card background preview",
      })}
      aspectRatio={MEMBER_CARD_BG_ASPECT_RATIO}
      className="pointer-events-none absolute inset-0 h-full w-full"
      edit={pendingEdit}
    />
  ) : null;

  return (
    <SettingsCard
      setting={settings.account.memberCardBackground}
      description={t("settings.account.memberCardBackground.description", {
        defaultValue: "Add a static image or animated GIF behind your row in the desktop member list sidebar.",
      })}
    >
      <div className="space-y-4">
        <div className="space-y-2">
          <p className="text-xs font-medium text-muted-foreground">
            {t("settings.account.memberCardBackground.previewHeading", {
              defaultValue: "Member list preview",
            })}
          </p>
          <div className="rounded-xl border border-border/70 bg-card p-3">
            <div
              className={`${MEMBER_CARD_SURFACE_CLASS} w-[240px] max-w-full ${MEMBER_CARD_ACTIVE_RING_CLASS}`}
              data-testid="member-card-background-preview"
            >
              <MemberCardBackgroundMedia
                active={hasBackground}
                staticSrc={pendingPreview ? null : savedUrl}
                staticLoaded
              >
                {pendingPreview}
              </MemberCardBackgroundMedia>
              <MemberCardRowBody
                avatar={(
                  <Avatar
                    userId={userId}
                    src={profile?.avatar_url}
                    alt={displayName}
                    fallback={initial}
                    fallbackColor={colorFor(userId)}
                    clientId={clientId}
                    size="sm"
                  />
                )}
                displayName={(
                  <StyledUserName
                    clientId={clientId}
                    userId={userId}
                    text={displayName}
                    style={profile?.username_style}
                    surface="member"
                    authoring
                  />
                )}
                userId={userId}
              />
            </div>
          </div>
        </div>

        {supportMessage && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
            <span>{supportMessage}</span>
            {support === "unknown" && (
              <Button type="button" variant="ghost" size="sm" onClick={onRetry}>
                {t("common.actions.retry", { defaultValue: "Retry" })}
              </Button>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={isSaving || isRemoving || !editable}
            onClick={() => fileInputRef.current?.click()}
          >
            <ImagePlus className="size-4" />
            {t("settings.account.memberCardBackground.choose", {
              defaultValue: "Choose image or GIF",
            })}
          </Button>
          {pendingEdit && (
            <Button
              type="button"
              disabled={isSaving || isRemoving || !editable}
              onClick={() => void handleSave()}
            >
              {isSaving ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t("common.status.saving", { defaultValue: "Saving…" })}
                </>
              ) : (
                t("common.actions.saveChanges", { defaultValue: "Save changes" })
              )}
            </Button>
          )}
          {hasBackground && (
            <Button
              type="button"
              variant="destructive-outline"
              disabled={isSaving || isRemoving || (!pendingEdit && !editable)}
              onClick={() => void handleRemove()}
            >
              {isRemoving ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t("common.status.removing", { defaultValue: "Removing…" })}
                </>
              ) : (
                <>
                  <Trash2 className="size-4" />
                  {t("common.actions.remove", { defaultValue: "Remove" })}
                </>
              )}
            </Button>
          )}
        </div>

        {success && (
          <div className="rounded-lg bg-emerald-500/10 px-4 py-3 text-sm text-emerald-600">
            {t("settings.account.memberCardBackground.updated", {
              defaultValue: "Member card background updated.",
            })}
          </div>
        )}
        <ImageUploadErrorBanner
          error={error}
          canSendAnyway={canSendWithoutStripping && Boolean(pendingEdit) && editable}
          disabled={isSaving || isRemoving}
          onSendAnyway={() => void handleSave({ skipMetadataStripping: true })}
        />

        <Input
          ref={fileInputRef}
          key={`member-card-bg-${clientId}`}
          type="file"
          onClick={(event) =>
            openUploadPicker(
              event,
              "avatar",
              (files) => setCropFile(files[0] ?? null),
              (message) => {
                setCanSendWithoutStripping(false);
                setError(message);
              },
            )
          }
          accept="image/jpeg,image/png,image/gif,image/webp"
          className="hidden"
          onChange={handleFileChange}
        />

        <ImageCropDialog
          file={cropFile}
          aspectRatio={MEMBER_CARD_BG_ASPECT_RATIO}
          dialogClassName="max-w-lg p-0"
          frameClassName="aspect-[9/2] w-full rounded-md"
          title={t("settings.account.memberCardBackground.cropTitle", {
            defaultValue: "Position card background",
          })}
          description={t("settings.account.memberCardBackground.cropDescription", {
            defaultValue: "Choose the region of the image or GIF to display behind your member list row.",
          })}
          confirmLabel={t("settings.account.profile.avatar.applyCrop", {
            defaultValue: "Apply crop",
          })}
          onCancel={() => setCropFile(null)}
          onConfirm={handleCropConfirm}
        />
      </div>
    </SettingsCard>
  );
}
