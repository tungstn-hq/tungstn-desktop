import { useEffect, useState } from "react";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { PreferenceToggleRow } from "@/features/settings/components/preference-toggle-row";
import { SettingsCard } from "@/features/settings/components/settings-card";
import { settings, settingTargetId } from "@/features/settings/model/settings-registry";
import { useToggleSetting } from "@/features/settings/model/use-toggle-setting";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { clearGifCategoryCache } from "@/features/timeline";
import {
  getCurrentLanguage,
  isSupportedLanguage,
  setAppLanguage,
  supportedLanguages,
} from "@/i18n";
import { useTranslation } from "react-i18next";
import { SettingsControlRow } from "@/shared/settings-shell";
import { useClientStore } from "@/stores/client-store";
import { DesktopUpdateModeSetting } from "./desktop-update-settings";
import { GifSearchApiKeyPanel } from "./gif-search-api-key-panel";
import { TrustedRemoteGifOriginsPanel } from "./trusted-remote-gif-origins-panel";

export function GeneralSettingsSection() {
  const { t } = useTranslation();
  const activeClientId = useClientStore((state) => state.activeClientId);
  const startupView = usePreference<"previous" | "inbox">(preferenceKeys.startupView, "previous");
  const tenorGifSearch = useToggleSetting(settings.general.gifSearch);
  const gifSearchUrl = usePreference<string | null>(preferenceKeys.gifSearchUrl, null);
  const gifSearchMatrixAuth = useToggleSetting(settings.general.gifSearchMatrixAuth);
  const urlPreviewInEncryptedChats = useToggleSetting(settings.general.encryptedUrlPreview);
  const autoLoadRemoteGifLinks = useToggleSetting(settings.general.autoLoadRemoteGifLinks);
  const askBeforeDeletingMessages = useToggleSetting(settings.general.askBeforeDeleting);
  const autoFocusMessageInput = useToggleSetting(settings.general.autofocusMessageInput);
  const automaticallyOpenSpace = useToggleSetting(settings.general.alwaysOpenSpace);
  const rememberLastOpenRoom = useToggleSetting(settings.general.rememberLastRoom);
  const previewMediaInPrivateRooms = useToggleSetting(
    settings.general.previewPrivateRoomMedia,
  );
  const previewMediaInPublicRooms = useToggleSetting(
    settings.general.previewPublicRoomMedia,
  );
  const autoplayGifs = useToggleSetting(settings.general.autoplayGifs);
  const collapseImagesByDefault = useToggleSetting(settings.general.collapseImages);
  const [gifSearchUrlDraft, setGifSearchUrlDraft] = useState("");

  useEffect(() => {
    setGifSearchUrlDraft(gifSearchUrl.value ?? "");
  }, [gifSearchUrl.value]);

  const currentLanguage = getCurrentLanguage();
  const isLoading =
    tenorGifSearch.isLoading ||
    gifSearchUrl.isLoading ||
    gifSearchMatrixAuth.isLoading ||
    urlPreviewInEncryptedChats.isLoading ||
    autoLoadRemoteGifLinks.isLoading ||
    askBeforeDeletingMessages.isLoading ||
    autoFocusMessageInput.isLoading ||
    automaticallyOpenSpace.isLoading ||
    rememberLastOpenRoom.isLoading ||
    previewMediaInPrivateRooms.isLoading ||
    previewMediaInPublicRooms.isLoading ||
    autoplayGifs.isLoading ||
    collapseImagesByDefault.isLoading;

  return (
    <div className="space-y-10">
      <SettingsCard
        setting={settings.general.language}
        description={t("settings.general.language.description", {
          defaultValue: "Choose the language used for Tungstn’s interface.",
        })}
      >
        <SettingsControlRow
          htmlFor="settings-display-language"
          title={t("settings.general.language.displayLanguage.title", {
            defaultValue: "Display language",
          })}
        >
          <Select
            value={currentLanguage}
            onValueChange={(value) => {
              if (!isSupportedLanguage(value)) return;
              void setAppLanguage(value);
            }}
          >
            <SelectTrigger id="settings-display-language" className="w-full min-w-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {supportedLanguages.map((language) => (
                <SelectItem key={language.code} value={language.code}>
                  {language.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsControlRow>
      </SettingsCard>

      <SettingsCard
        setting={settings.general.thirdPartyServices}
        description={t("settings.general.thirdParty.description", {
          defaultValue: "Service integrations and privacy-sensitive URL preview behavior.",
        })}
      >
        <PreferenceToggleRow
          setting={settings.general.gifSearch}
          description={t("settings.general.thirdParty.gifSearch.description", {
            defaultValue: "Enable GIF search using your configured Tenor- or KLIPY-compatible endpoint.",
          })}
          checked={tenorGifSearch.value}
          disabled={isLoading}
          onCheckedChange={(checked) => {
            void tenorGifSearch.setValue(checked);
          }}
        />
        <label className="block space-y-2 py-3">
          <div className="space-y-1">
            <div className="text-sm font-medium text-foreground">
              {t("settings.general.thirdParty.gifSearchUrl.title", {
                defaultValue: "Custom GIF Search URL",
              })}
            </div>
            <div className="text-xs text-muted-foreground">
              {t("settings.general.thirdParty.gifSearchUrl.description", {
                defaultValue:
                  "Tenor- or KLIPY-compatible HTTPS base URL (e.g. https://api.klipy.com/v2 or a custom /api/v2 proxy).",
              })}
            </div>
          </div>
          <Input
            type="url"
            value={gifSearchUrlDraft}
            disabled={isLoading}
            placeholder="https://api.klipy.com/v2"
            className="h-10 w-full"
            onChange={(event) => {
              const nextValue = event.target.value;
              setGifSearchUrlDraft(nextValue);
              clearGifCategoryCache(activeClientId ?? undefined);
              void gifSearchUrl.setValue(nextValue.trim() === "" ? null : nextValue);
            }}
          />
        </label>
        <GifSearchApiKeyPanel
          clientId={activeClientId}
          savedGifSearchUrl={gifSearchUrl.value}
          matrixAuthEnabled={gifSearchMatrixAuth.value}
          disabled={isLoading}
        />
        <PreferenceToggleRow
          setting={settings.general.gifSearchMatrixAuth}
          description={t("settings.general.thirdParty.gifSearchMatrixAuth.description", {
            defaultValue:
              "Send a short-lived Matrix OpenID token to your custom HTTPS GIF search endpoint to prove your account identity. Your Matrix password and session token are never shared.",
          })}
          checked={gifSearchMatrixAuth.value}
          disabled={isLoading}
          onCheckedChange={(checked) => {
            clearGifCategoryCache(activeClientId ?? undefined);
            void gifSearchMatrixAuth.setValue(checked);
          }}
        />
        {gifSearchMatrixAuth.value && gifSearchUrlDraft.trim().toLowerCase().startsWith("http://") && (
          <p className="pb-2 text-xs text-muted-foreground">
            {t("settings.general.thirdParty.gifSearchMatrixAuth.httpsRequiredHint", {
              defaultValue:
                "Matrix authentication requires an https:// GIF search URL and will not send tokens over http://.",
            })}
          </p>
        )}
        <PreferenceToggleRow
          setting={settings.general.encryptedUrlPreview}
          description={t("settings.general.thirdParty.encryptedPreview.description", {
            defaultValue: "Automatically fetch link previews directly from YouTube, Vimeo, Spotify, SoundCloud, X, and TikTok (not your homeserver). Embedded players only load when you click play.",
          })}
          checked={urlPreviewInEncryptedChats.value}
          disabled={isLoading}
          onCheckedChange={(checked) => {
            void urlPreviewInEncryptedChats.setValue(checked);
          }}
        />
        <PreferenceToggleRow
          setting={settings.general.autoLoadRemoteGifLinks}
          description={t("settings.general.thirdParty.autoLoadRemoteGifs.description", {
            defaultValue:
              "Automatically load standalone .gif and .webp links from any external host when Link previews and media previews are enabled. Connecting directly to those hosts reveals your IP address and when you view a message.",
          })}
          checked={autoLoadRemoteGifLinks.value}
          disabled={isLoading}
          onCheckedChange={(checked) => {
            void autoLoadRemoteGifLinks.setValue(checked);
          }}
        />
        {!urlPreviewInEncryptedChats.value && (
          <p className="pb-2 text-xs text-muted-foreground">
            {t("settings.general.thirdParty.autoLoadRemoteGifs.linkPreviewsOffHint", {
              defaultValue:
                "Enable Link previews above for external GIF links to appear in the timeline.",
            })}
          </p>
        )}
        <TrustedRemoteGifOriginsPanel clientId={activeClientId} />
      </SettingsCard>

      <SettingsCard
        setting={settings.general.appBehavior}
        description={t("settings.general.appBehavior.description", {
          defaultValue: "Set defaults for room navigation, messages, and desktop updates.",
        })}
      >
        <PreferenceToggleRow
          setting={settings.general.askBeforeDeleting}
          description={t("settings.general.appBehavior.askBeforeDeleting.description", {
            defaultValue: "Show a confirmation prompt before removing a message.",
          })}
          checked={askBeforeDeletingMessages.value}
          disabled={isLoading}
          onCheckedChange={(checked) => {
            void askBeforeDeletingMessages.setValue(checked);
          }}
        />
        <PreferenceToggleRow
          setting={settings.general.autofocusMessageInput}
          description={t("settings.general.appBehavior.autofocusMessageInput.description", {
            defaultValue: "Place keyboard focus in the message composer when a room opens.",
          })}
          checked={autoFocusMessageInput.value}
          disabled={isLoading}
          onCheckedChange={(checked) => {
            void autoFocusMessageInput.setValue(checked);
          }}
        />
        <PreferenceToggleRow
          setting={settings.general.alwaysOpenSpace}
          description={t("settings.general.appBehavior.alwaysOpenSpace.description", {
            defaultValue: "When entering a room from elsewhere, also reveal its parent space when available.",
          })}
          checked={automaticallyOpenSpace.value}
          disabled={isLoading}
          onCheckedChange={(checked) => {
            void automaticallyOpenSpace.setValue(checked);
          }}
        />
        <PreferenceToggleRow
          setting={settings.general.rememberLastRoom}
          description={t("settings.general.appBehavior.rememberLastOpenRoom.description", {
            defaultValue: "Reopen the last room you viewed when switching between Messages, Other rooms, and spaces.",
          })}
          checked={rememberLastOpenRoom.value}
          disabled={isLoading}
          onCheckedChange={(checked) => {
            void rememberLastOpenRoom.setValue(checked);
          }}
        />
        <SettingsControlRow
          htmlFor="startup-view"
          data-setting-id={settingTargetId(settings.general.startupView)}
          tabIndex={-1}
          className="rounded-lg outline-none transition-[box-shadow] data-[setting-focused=true]:ring-2 data-[setting-focused=true]:ring-ring/40"
          title={t("settings.general.startup.label", { defaultValue: "On startup" })}
          description={t("settings.general.startup.description", {
            defaultValue: "Choose what opens when you start Tungstn.",
          })}
        >
          <Select
            value={startupView.value}
            disabled={startupView.isLoading}
            onValueChange={(value) => {
              void startupView.setValue(value as "previous" | "inbox");
            }}
          >
            <SelectTrigger
              id="startup-view"
              aria-describedby="startup-view-description"
              className="w-full min-w-0"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="previous">
                {t("settings.general.startup.previous", {
                  defaultValue: "Continue where I left off",
                })}
              </SelectItem>
              <SelectItem value="inbox">
                {t("settings.general.startup.inbox", { defaultValue: "Open Inbox" })}
              </SelectItem>
            </SelectContent>
          </Select>
        </SettingsControlRow>
        <DesktopUpdateModeSetting />
      </SettingsCard>

      <SettingsCard
        setting={settings.general.mediaPreview}
        description={t("settings.general.mediaPreview.description", {
          defaultValue: "Control automatic previews for media by room privacy.",
        })}
      >
        <PreferenceToggleRow
          setting={settings.general.autoplayGifs}
          description={t("settings.general.mediaPreview.autoplayGifs.description", {
            defaultValue: "Animate GIFs and animated image previews automatically while Tungstn is focused.",
          })}
          checked={autoplayGifs.value}
          disabled={isLoading}
          onCheckedChange={(checked) => {
            void autoplayGifs.setValue(checked);
          }}
        />
        <PreferenceToggleRow
          setting={settings.general.collapseImages}
          description={t("settings.general.mediaPreview.collapseImagesByDefault.description", {
            defaultValue: "Start timeline images and animated GIFs collapsed.",
          })}
          checked={collapseImagesByDefault.value}
          disabled={isLoading}
          onCheckedChange={(checked) => {
            void collapseImagesByDefault.setValue(checked);
          }}
        />
        <PreferenceToggleRow
          setting={settings.general.previewPrivateRoomMedia}
          description={t("settings.general.mediaPreview.privateRooms.description", {
            defaultValue: "Preview images, videos, and stickers in private chats.",
          })}
          checked={previewMediaInPrivateRooms.value}
          disabled={isLoading}
          onCheckedChange={(checked) => {
            void previewMediaInPrivateRooms.setValue(checked);
          }}
        />
        <PreferenceToggleRow
          setting={settings.general.previewPublicRoomMedia}
          description={t("settings.general.mediaPreview.publicRooms.description", {
            defaultValue: "Preview images, videos, and stickers in public rooms.",
          })}
          checked={previewMediaInPublicRooms.value}
          disabled={isLoading}
          onCheckedChange={(checked) => {
            void previewMediaInPublicRooms.setValue(checked);
          }}
        />
      </SettingsCard>
    </div>
  );
}
