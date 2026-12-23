import { openUploadPicker } from "@/core/platform/upload-files";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { CoreCommandError } from "@/core/bridge/common";
import { canBypassImageMetadataStripping } from "@/core/bridge/image-preparation-errors";
import * as profileBridge from "@/core/bridge/profile";
import type { ProfileFieldSupport, UserProfile } from "@/generated/bindings";
import { MemberCardBackgroundCard } from "../components/member-card-background-card";
import { NameStyleCard } from "../components/name-style-card";
import { ProfileHeaderPreviewEditor } from "../components/profile-banner-preview";
import { profileCache } from "@/features/profile";
import { SettingsCard } from "@/features/settings/components/settings-card";
import { settings } from "@/features/settings/model/settings-registry";
import { AvatarCropDialog } from "@/shared/avatar-crop-dialog";
import { ImageCropDialog } from "@/shared/image-crop-dialog";
import { savePendingAvatar, type PendingAvatarEdit } from "@/shared/avatar-image-service";
import { ImageUploadErrorBanner } from "@/shared/image-upload-error-banner";
import { useClientStore } from "@/stores/client-store";
import { useTranslation } from "react-i18next";

const PROFILE_BANNER_ASPECT_RATIO = 5 / 2;

export function AccountProfileSettingsSection() {
  const generation = useSyncExternalStore(profileCache.subscribeGeneration, profileCache.getGeneration);
  const activeClientId = useClientStore((state) => state.activeClientId);
  const [profiles, setProfiles] = useState<Record<string, UserProfile | null>>({});
  const [profileFieldSupport, setProfileFieldSupport] = useState<Record<string, ProfileFieldSupport | null>>({});
  const [loadingProfiles, setLoadingProfiles] = useState(false);

  useEffect(() => {
    let cancelled = false;

    async function loadProfiles() {
      if (!activeClientId) {
        setProfiles({});
        setProfileFieldSupport({});
        return;
      }

      setProfiles({});
      setLoadingProfiles(true);
      try {
        const [profileEntries, supportEntries] = await Promise.all([
          (useClientStore.getState().myProfile?.user_id
            ? profileCache.request(activeClientId, useClientStore.getState().myProfile!.user_id, { explicit: true })
            : profileBridge.getMyProfile(activeClientId).then((profile) => {
                if (!cancelled && generation === profileCache.getGeneration()) {
                  profileCache.seed(activeClientId, profile);
                }
                return profile;
              }))
            .then((profile) => [[activeClientId, profile] as const])
            .catch(() => [[activeClientId, null] as const]),
          profileBridge
            .getProfileFieldSupport(activeClientId)
            .then((support) => [[activeClientId, support] as const])
            .catch(() => [[activeClientId, null] as const]),
        ]);
        if (!cancelled) {
          setProfiles(Object.fromEntries(profileEntries));
          setProfileFieldSupport(Object.fromEntries(supportEntries));
        }
      } finally {
        if (!cancelled) {
          setLoadingProfiles(false);
        }
      }
    }

    void loadProfiles();

    return () => {
      cancelled = true;
    };
  }, [activeClientId, generation]);

  const refreshProfile = async (clientId: string) => {
    try {
      const userId = profiles[clientId]?.user_id;
      const profile = userId
        ? await profileCache.request(clientId, userId, { explicit: true, force: true })
        : await profileBridge.getMyProfile(clientId);
      if (generation !== profileCache.getGeneration()) return;
      setProfiles((prev) => ({ ...prev, [clientId]: profile }));
      void useClientStore.getState().refreshMyProfile();
    } catch {
      // keep stale data rather than hiding the card
    }
  };

  const retryFieldSupport = (clientId: string) => {
    void profileBridge
      .getProfileFieldSupport(clientId)
      .then((support) => {
        if (generation === profileCache.getGeneration()) {
          setProfileFieldSupport((previous) => ({ ...previous, [clientId]: support }));
        }
      })
      .catch(() => {});
  };

  return (
    <div className="space-y-10">
      {activeClientId ? (
        <>
          <EditProfileCard
            key={activeClientId}
            clientId={activeClientId}
            profile={profiles[activeClientId] ?? null}
            fieldSupport={profileFieldSupport[activeClientId] ?? null}
            isLoading={loadingProfiles}
            onSaved={() => void refreshProfile(activeClientId)}
            onRetrySupport={() => retryFieldSupport(activeClientId)}
          />
          <MemberCardBackgroundCard
            key={`card-bg-${activeClientId}`}
            clientId={activeClientId}
            profile={profiles[activeClientId] ?? null}
            support={profileFieldSupport[activeClientId]?.member_card_background ?? "unknown"}
            onSaved={() => void refreshProfile(activeClientId)}
            onRetry={() => retryFieldSupport(activeClientId)}
          />
          <NameStyleCard
            clientId={activeClientId}
            profile={profiles[activeClientId] ?? null}
            support={profileFieldSupport[activeClientId]?.username_style ?? "unknown"}
            onSaved={() => void refreshProfile(activeClientId)}
            onRetry={() => retryFieldSupport(activeClientId)}
          />
        </>
      ) : null}
    </div>
  );
}

interface EditProfileCardProps {
  clientId: string;
  profile: UserProfile | null;
  fieldSupport: ProfileFieldSupport | null;
  isLoading: boolean;
  onSaved: () => void;
  onRetrySupport: () => void;
}

function EditProfileCard({
  clientId,
  profile,
  fieldSupport,
  isLoading,
  onSaved,
  onRetrySupport,
}: EditProfileCardProps) {
  const { t } = useTranslation();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [displayName, setDisplayName] = useState(profile?.display_name ?? "");
  const [profileStatus, setProfileStatus] = useState(profile?.profile_status ?? "");
  const [profileBio, setProfileBio] = useState(profile?.profile_bio ?? "");
  const [avatarCropFile, setAvatarCropFile] = useState<File | null>(null);
  const [pendingAvatar, setPendingAvatar] = useState<PendingAvatarEdit | null>(null);
  const [bannerCropFile, setBannerCropFile] = useState<File | null>(null);
  const [pendingBanner, setPendingBanner] = useState<PendingAvatarEdit | null>(null);
  const [removingAvatar, setRemovingAvatar] = useState(false);
  const [removingBanner, setRemovingBanner] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const isSavingRef = useRef(isSaving);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [metadataBypassTarget, setMetadataBypassTarget] = useState<"avatar" | "banner" | null>(null);
  const [saveSuccess, setSaveSuccess] = useState(false);

  useEffect(() => {
    isSavingRef.current = isSaving;
  }, [isSaving]);

  useEffect(() => {
    if (profile && !isSavingRef.current) {
      setDisplayName(profile.display_name ?? "");
      setProfileStatus(profile.profile_status ?? "");
      setProfileBio(profile.profile_bio ?? "");
    }
  }, [profile?.display_name, profile?.profile_status, profile?.profile_bio]);

  const statusUnavailable = fieldSupport?.profile_status !== "editable";
  const bioUnavailable = fieldSupport?.profile_bio !== "editable";
  const bannerSupport = fieldSupport?.profile_banner ?? "unknown";
  const bannerUnavailable = bannerSupport !== "editable";
  const profileFieldsUnavailable = statusUnavailable && bioUnavailable;
  const busy = isSaving || removingAvatar || removingBanner;
  const statusDisabled = busy || statusUnavailable;
  const bioDisabled = busy || bioUnavailable;
  const statusChanged =
    !statusUnavailable && profileStatus !== (profile?.profile_status ?? "");
  const bioChanged =
    !bioUnavailable && profileBio !== (profile?.profile_bio ?? "");
  const isDirty =
    displayName !== (profile?.display_name ?? "") ||
    statusChanged ||
    bioChanged ||
    pendingAvatar !== null ||
    (!bannerUnavailable && pendingBanner !== null);

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) setAvatarCropFile(file);
    event.target.value = "";
  };

  const handleAvatarCropConfirm = (edit: PendingAvatarEdit) => {
    setPendingAvatar(edit);
    setAvatarCropFile(null);
    setSaveError(null);
    setMetadataBypassTarget(null);
    setSaveSuccess(false);
  };

  const handleBannerCropConfirm = (edit: PendingAvatarEdit) => {
    setPendingBanner(edit);
    setBannerCropFile(null);
    setSaveError(null);
    setMetadataBypassTarget(null);
    setSaveSuccess(false);
  };

  const handleSave = async (bypassTarget?: "avatar" | "banner") => {
    setSaveError(null);
    setMetadataBypassTarget(null);
    setSaveSuccess(false);
    setIsSaving(true);
    let activeImageUpload: "avatar" | "banner" | null = null;
    try {
      if (displayName !== (profile?.display_name ?? "")) {
        await profileBridge.setDisplayName(clientId, displayName);
      }
      if (!statusUnavailable && profileStatus !== (profile?.profile_status ?? "")) {
        await profileBridge.setProfileStatus(clientId, profileStatus.trim() === "" ? null : profileStatus);
      }
      if (!bioUnavailable && profileBio !== (profile?.profile_bio ?? "")) {
        await profileBridge.setProfileBio(clientId, profileBio.trim() === "" ? null : profileBio);
      }
      if (pendingAvatar) {
        activeImageUpload = "avatar";
        await savePendingAvatar(
          { kind: "profile", clientId },
          pendingAvatar,
          bypassTarget === "avatar" ? { skipMetadataStripping: true } : undefined,
        );
        setPendingAvatar(null);
      }
      if (!bannerUnavailable && pendingBanner) {
        activeImageUpload = "banner";
        await savePendingAvatar(
          { kind: "profile-banner", clientId },
          pendingBanner,
          bypassTarget === "banner" ? { skipMetadataStripping: true } : undefined,
        );
        setPendingBanner(null);
      }
      setSaveSuccess(true);
      onSaved();
    } catch (e) {
      if (
        activeImageUpload
        && bypassTarget !== activeImageUpload
        && e instanceof CoreCommandError
        && canBypassImageMetadataStripping(e.code)
      ) {
        setMetadataBypassTarget(activeImageUpload);
      }
      setSaveError(
        e instanceof Error
          ? e.message
          : t("settings.account.profile.errors.saveFailed", { defaultValue: "Failed to save profile" }),
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleRemoveAvatar = async () => {
    if (pendingAvatar && !profile?.avatar_url) {
      setPendingAvatar(null);
      setSaveError(null);
      setMetadataBypassTarget(null);
      return;
    }
    setSaveError(null);
    setMetadataBypassTarget(null);
    setRemovingAvatar(true);
    try {
      await profileBridge.removeAvatar(clientId);
      setPendingAvatar(null);
      onSaved();
    } catch (e) {
      setSaveError(
        e instanceof Error
          ? e.message
          : t("settings.account.profile.errors.removeAvatarFailed", {
              defaultValue: "Failed to remove avatar",
            }),
      );
    } finally {
      setRemovingAvatar(false);
    }
  };

  const handleRemoveBanner = async () => {
    if (pendingBanner && !profile?.banner_url) {
      setPendingBanner(null);
      setSaveError(null);
      setMetadataBypassTarget(null);
      return;
    }
    setSaveError(null);
    setMetadataBypassTarget(null);
    setRemovingBanner(true);
    try {
      await profileBridge.removeProfileBanner(clientId);
      setPendingBanner(null);
      onSaved();
    } catch (e) {
      setSaveError(
        e instanceof Error
          ? e.message
          : t("settings.account.profile.errors.removeBannerFailed", {
              defaultValue: "Failed to remove banner",
            }),
      );
    } finally {
      setRemovingBanner(false);
    }
  };

  const handlePickerError = (message: string) => {
    setMetadataBypassTarget(null);
    setSaveError(message);
  };

  const userId = profile?.user_id ?? clientId;
  const hasAvatar = pendingAvatar !== null || Boolean(profile?.avatar_url);
  const hasBanner = pendingBanner !== null || Boolean(profile?.banner_url);

  if (isLoading && !profile) {
    return (
      <SettingsCard
        setting={settings.account.editProfile}
        description={t("settings.account.profile.edit.loadingDescription", {
          defaultValue: "Loading profile…",
        })}
      >
        <div className="flex items-center gap-2 py-3 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t("common.status.loading", { defaultValue: "Loading…" })}
        </div>
      </SettingsCard>
    );
  }

  return (
    <SettingsCard
      setting={settings.account.editProfile}
      description={t("settings.account.profile.edit.description", {
        defaultValue: "Display name, banner, and avatar for {{userId}}",
        userId,
      })}
    >
      <div
        className="grid min-w-0 items-start gap-6 @[42rem]/settings-main:grid-cols-[19rem_minmax(0,1fr)]"
        data-testid="edit-profile-grid"
      >
        <div className="min-w-0">
          <ProfileHeaderPreviewEditor
            clientId={clientId}
            userId={userId}
            displayName={displayName}
            profileStatus={profileStatus}
            profileBio={profileBio}
            usernameStyle={profile?.username_style}
            avatarUrl={profile?.avatar_url}
            bannerUrl={profile?.banner_url}
            pendingAvatar={pendingAvatar}
            pendingBanner={pendingBanner}
            bannerSupport={bannerSupport}
            disabled={busy}
            onSelectAvatarClick={() => fileInputRef.current?.click()}
            onBannerFileSelected={setBannerCropFile}
            onBannerPickerError={handlePickerError}
            onRetrySupport={onRetrySupport}
          />
        </div>

        <div className="flex min-w-0 flex-col gap-5">
          <div className="flex flex-col gap-2">
            <Label htmlFor={`display-name-${clientId}`}>
              {t("settings.account.profile.fields.displayName", { defaultValue: "Display name" })}
            </Label>
            <Input
              id={`display-name-${clientId}`}
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder={t("settings.account.profile.fields.displayNamePlaceholder", {
                defaultValue: "Your display name",
              })}
              disabled={busy}
            />
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor={`profile-status-${clientId}`}>
              {t("settings.account.profile.fields.status", { defaultValue: "Status" })}
            </Label>
            <Input
              id={`profile-status-${clientId}`}
              aria-describedby={`profile-status-hint-${clientId}`}
              value={profileStatus}
              onChange={(e) => setProfileStatus(e.target.value)}
              placeholder={
                profileFieldsUnavailable
                  ? t("settings.account.profile.fields.statusUnavailablePlaceholder", {
                      defaultValue: "Status unavailable on this homeserver",
                    })
                  : t("settings.account.profile.fields.statusPlaceholder", {
                      defaultValue: "What should other people see?",
                    })
              }
              disabled={statusDisabled}
              maxLength={140}
            />
            <p id={`profile-status-hint-${clientId}`} className="text-xs text-muted-foreground">
              {t("settings.account.profile.fields.statusDescription", {
                defaultValue: "Set a status for people who view your profile.",
              })}
            </p>
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor={`profile-bio-${clientId}`}>
              {t("settings.account.profile.fields.bio", { defaultValue: "Bio" })}
            </Label>
            <Textarea
              id={`profile-bio-${clientId}`}
              aria-describedby={`profile-bio-hint-${clientId}`}
              value={profileBio}
              onChange={(e) => setProfileBio(e.target.value)}
              placeholder={
                profileFieldsUnavailable
                  ? t("settings.account.profile.fields.bioUnavailablePlaceholder", {
                      defaultValue: "Bio unavailable on this homeserver",
                    })
                  : t("settings.account.profile.fields.bioPlaceholder", {
                      defaultValue: "Tell people a bit about yourself",
                    })
              }
              disabled={bioDisabled}
            />
            <p id={`profile-bio-hint-${clientId}`} className="text-xs text-muted-foreground">
              {t("settings.account.profile.fields.bioDescription", {
                defaultValue: "You can use multiple lines. Leave this blank to remove your bio.",
              })}
            </p>
          </div>

          {profileFieldsUnavailable ? (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-700 dark:text-amber-300">
              {t("settings.account.profile.fields.unavailableWarning", {
                defaultValue: "Status and bio are unavailable on this homeserver right now.",
              })}
            </div>
          ) : null}
        </div>

        <div
          className="flex flex-wrap items-center gap-2 border-t border-border/70 pt-4 @[42rem]/settings-main:col-span-2"
          data-testid="edit-profile-actions"
        >
          <Button type="button" onClick={() => void handleSave()} disabled={busy || !isDirty}>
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
            disabled={busy || !hasAvatar}
            onClick={() => void handleRemoveAvatar()}
          >
            {removingAvatar ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                {t("common.status.removing", { defaultValue: "Removing…" })}
              </>
            ) : (
              t("settings.account.profile.avatar.remove", { defaultValue: "Remove avatar" })
            )}
          </Button>
          <Button
            type="button"
            variant="destructive-outline"
            disabled={busy || !hasBanner || (!pendingBanner && bannerUnavailable)}
            onClick={() => void handleRemoveBanner()}
          >
            {removingBanner ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                {t("common.status.removing", { defaultValue: "Removing…" })}
              </>
            ) : (
              t("settings.account.profile.banner.remove", { defaultValue: "Remove banner" })
            )}
          </Button>
        </div>
      </div>

      <Input
        ref={fileInputRef}
        key={clientId}
        type="file"
        onClick={(event) => openUploadPicker(event, "avatar", (files) => setAvatarCropFile(files[0] ?? null), handlePickerError)}
        accept="image/jpeg,image/png,image/gif,image/webp"
        className="hidden"
        onChange={handleFileChange}
      />
      <AvatarCropDialog
        file={avatarCropFile}
        shape="round"
        title={t("settings.account.profile.avatar.cropTitle", { defaultValue: "Position avatar" })}
        description={t("settings.account.profile.avatar.cropDescription", {
          defaultValue: "Choose the part of the image to use as your avatar.",
        })}
        confirmLabel={t("settings.account.profile.avatar.applyCrop", { defaultValue: "Apply crop" })}
        onCancel={() => setAvatarCropFile(null)}
        onConfirm={handleAvatarCropConfirm}
      />
      <ImageCropDialog
        file={bannerCropFile}
        aspectRatio={PROFILE_BANNER_ASPECT_RATIO}
        dialogClassName="max-w-lg p-0"
        frameClassName="aspect-[5/2] w-full rounded-xl"
        title={t("settings.account.profile.banner.cropTitle", { defaultValue: "Position profile banner" })}
        description={t("settings.account.profile.banner.cropDescription", {
          defaultValue: "Choose the part of the image to use as your profile banner.",
        })}
        confirmLabel={t("settings.account.profile.avatar.applyCrop", { defaultValue: "Apply crop" })}
        onCancel={() => setBannerCropFile(null)}
        onConfirm={handleBannerCropConfirm}
      />

      {saveSuccess ? (
        <div className="rounded-lg bg-emerald-500/10 px-4 py-3 text-sm text-emerald-600">
          {t("settings.account.profile.success.updated", { defaultValue: "Profile updated." })}
        </div>
      ) : null}
      <ImageUploadErrorBanner
        error={saveError}
        canSendAnyway={
          (metadataBypassTarget === "avatar" && Boolean(pendingAvatar))
          || (metadataBypassTarget === "banner" && !bannerUnavailable && Boolean(pendingBanner))
        }
        disabled={busy}
        onSendAnyway={metadataBypassTarget ? () => void handleSave(metadataBypassTarget) : undefined}
      />
    </SettingsCard>
  );
}
