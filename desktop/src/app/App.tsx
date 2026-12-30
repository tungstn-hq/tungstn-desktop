import { downloadKeyClientId } from "../../electron/download-key";
import { RestartUpdateButton } from "@/features/shell/components/restart-update-button";
import { listenForUpdateReconnect } from "@/core/platform/desktop-updates";
import { listenForDraftFlush } from "@/features/timeline/draft-access";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useClientStore } from "@/stores/client-store";
import { useApplyAppearancePreferences } from "@/hooks/use-preference";
import { useApplyAudioDevicePreferences } from "@/hooks/use-audio-devices";
import { useApplyVideoDevicePreferences } from "@/hooks/use-video-devices";
import { AppView } from "@/app/app-view";
import { LogoutCleanupNotice, QrLoginReviewNotice, SessionRestoreNotice } from "@/features/auth";
import { LoadingScreen } from "@/features/app-loading";
import { ExternalCommandListener } from "@/core/commands/external-command-listener";
import { ShortcutListener } from "@/core/shortcuts/shortcut-listener";
import { Toaster } from "@/components/ui/sonner";
import { AvatarMotionProvider } from "@/components/avatar-motion";
import { UserContextMenuProvider } from "@/features/room-members";
import { startSoundboardVoiceLifecycle } from "@/features/soundboard";
import { useVoiceParticipantMenuContext } from "@/features/voice";
import { ExternalVoiceFocusConsentDialog } from "@/features/voice/components/external-voice-focus-consent-dialog";
import { IncomingCallToastListener } from "@/features/voice/components/incoming-call-toast";
import { OutgoingCallToastListener } from "@/features/voice/components/outgoing-call-toast";
import {
  onMediaDownloadFinished,
  openMediaDownload,
  revealDownloadOnly,
  showMediaDownload,
} from "@/core/platform/media-downloads";

function MediaDownloadToastListener() {
  const { t } = useTranslation();

  useEffect(() => {
    return onMediaDownloadFinished((event) => {
      const ownsDownload = () => downloadKeyClientId(event.mediaKey) === useClientStore.getState().activeClientId;
      if (event.state !== "completed" || !ownsDownload()) return;

      const showMissingToast = () => {
        toast.error(t("downloads.errors.missing", {
          defaultValue: "That file is no longer available at its downloaded location.",
        }));
      };

      const reveal = revealDownloadOnly(event.filename);
      toast.success(t("downloads.toast.ready", { defaultValue: "Download ready" }), {
        action: {
          label: reveal ? t("downloads.actions.showInFolder", { defaultValue: "Show in folder" })
            : t("common.actions.open", { defaultValue: "Open" }),
          onClick: () => {
            if (!ownsDownload()) return;
            void openMediaDownload(event.mediaKey)
              .then((result) => {
                if (!result.ok && result.reason !== "cancelled") showMissingToast();
              });
          },
        },
        cancel: reveal ? undefined : {
          label: t("downloads.actions.showInFolder", { defaultValue: "Show in folder" }),
          onClick: () => {
            if (!ownsDownload()) return;
            void showMediaDownload(event.mediaKey)
              .then((result) => {
                if (!result.ok) showMissingToast();
              });
          },
        },
        description: event.filename,
        duration: 10_000,
        id: `media-download-${event.mediaKey}`,
      });
    });
  }, [t]);

  return null;
}

export function App() {
  useEffect(listenForDraftFlush, []);
  useEffect(listenForUpdateReconnect, []);
  useEffect(startSoundboardVoiceLifecycle, []);
  const isLoggedIn = useClientStore((s) => s.isLoggedIn);
  const activeClientId = useClientStore((s) => s.activeClientId);
  const isRestoring = useClientStore((s) => s.isRestoring);
  const restoreNeedsRetry = useClientStore((s) => s.restoreNeedsRetry);
  const restoreSessions = useClientStore((s) => s.restoreSessions);

  const [loadingMounted, setLoadingMounted] = useState(true);
  const [loadingExiting, setLoadingExiting] = useState(false);

  useApplyAppearancePreferences();
  useApplyAudioDevicePreferences();
  useApplyVideoDevicePreferences();

  useEffect(() => {
    restoreSessions();
  }, [restoreSessions]);

  // Defer view rendering until initial auth restore resolves to avoid
  // briefly showing login before we know whether a saved session exists.
  const authResolved = !isRestoring || restoreNeedsRetry || isLoggedIn;

  // The app shell is ready once session restore resolves; data-specific
  // readiness is shown inside each surface instead of blocking the shell.
  const isAppReady = authResolved;

  useEffect(() => {
    if (isAppReady && loadingMounted && !loadingExiting) {
      setLoadingExiting(true);
    }
  }, [isAppReady, loadingMounted, loadingExiting]);

  useEffect(() => {
    if (!loadingExiting) return;
    const timeoutId = window.setTimeout(() => {
      setLoadingMounted(false);
    }, 700);
    return () => window.clearTimeout(timeoutId);
  }, [loadingExiting]);

  return (
    <AvatarMotionProvider>
      <UserContextMenuProvider useVoiceContext={useVoiceParticipantMenuContext}>
        <div className="select-none">
          <ExternalCommandListener />
          <ShortcutListener />
          {!isLoggedIn && <RestartUpdateButton fullLabel className="fixed top-2 right-3 z-50" />}
          <MediaDownloadToastListener />
          <IncomingCallToastListener />
          <OutgoingCallToastListener />
          <ExternalVoiceFocusConsentDialog />
          {restoreNeedsRetry && !isLoggedIn ? (
            <main className="grid min-h-screen place-items-center bg-background p-4">
              <div className="w-full max-w-lg"><SessionRestoreNotice layout="panel" /></div>
            </main>
          ) : authResolved && (
            <AppView isLoggedIn={isLoggedIn} activeClientId={activeClientId} sessionRestoreNotice={<SessionRestoreNotice />} />
          )}
          <LogoutCleanupNotice />
          {authResolved && <QrLoginReviewNotice />}
          {loadingMounted && (
            <LoadingScreen
              isExiting={loadingExiting}
              onExited={() => setLoadingMounted(false)}
            />
          )}
          <Toaster closeButton position="bottom-right" richColors />
        </div>
      </UserContextMenuProvider>
    </AvatarMotionProvider>
  );
}
