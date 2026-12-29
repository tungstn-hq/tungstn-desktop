import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter,
  DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { StatusPanel } from "@/components/ui/status-panel";
import { listQrLogins, releaseQrLogin } from "@/core/bridge/qr-login";
import { getElectronApi } from "@/core/platform/electron-api";
import { QrLoginReviewController, type QrLoginReview } from "../model/qr-login-review";
import { onQrLoginHandoff } from "../model/qr-login-handoff";

function ReviewDetails({ review }: { review: QrLoginReview }) {
  const { t } = useTranslation();
  function resultMessage() {
    switch (review.status) {
      case "signed_in":
        return t("auth.qrReview.signedIn", { defaultValue: "A previous QR sign-in completed. Use the account switcher to check your signed-in accounts. If the account is missing, restart Tungstn to reload saved accounts. Device security and chat availability are shown for the account you open." });
      case "cancelled":
        return t("auth.qrReview.cancelled", { defaultValue: "This QR sign-in was cancelled." });
      case "reauthentication":
        return t("auth.qrReview.reauthentication", { defaultValue: "An account already saved on this desktop needs you to sign in again. Its existing encryption files were kept. Use password or browser sign-in for that account." });
      case "unknown":
        return t("auth.qrReview.unknown", { defaultValue: "The result of this QR sign-in could not be confirmed. Check your account's sessions from another signed-in app and remove any unused session." });
      default:
        return t("auth.qrReview.failed", { defaultValue: "This QR sign-in did not finish. You can use password or browser sign-in instead." });
    }
  }
  return (
    <div className="mb-5 space-y-3 text-sm">
      <p>{resultMessage()}</p>
      {review.remoteCleanup && review.remoteCleanup !== "unknown" && (
        <StatusPanel variant="error" className="break-words">
          {t("auth.qrReview.remoteCleanup", {
            defaultValue: "An unused sign-in for {{userId}} could not be removed from the server. From another signed-in app, open that account's session settings and remove session {{deviceId}}. This desktop has no saved credentials to retry its removal.",
            userId: review.remoteCleanup.userId,
            deviceId: review.remoteCleanup.deviceId,
          })}
        </StatusPanel>
      )}
      {review.localCleanupPending && (
        <StatusPanel variant="warning">
          {t("auth.qrReview.localCleanup", { defaultValue: "Removal of unused local sign-in files is pending or could not be confirmed. Check disk space and file permissions, then restart Tungstn to retry cleanup before sharing this desktop profile." })}
        </StatusPanel>
      )}
      <p className="text-muted-foreground">
        {t("auth.qrReview.acknowledgement", { defaultValue: "Review the result and any cleanup steps above. Acknowledging this result dismisses its notice." })}
      </p>
    </div>
  );
}

/** Above routes: changing accounts or closing login must not discard cleanup outcomes. */
export function QrLoginReviewNotice() {
  const { t } = useTranslation();
  const [controller] = useState(() => new QrLoginReviewController({ list: listQrLogins, release: releaseQrLogin }));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const review = state.reviews.find((entry) => entry.id === reviewing);
  const terminal = state.reviews.find((entry) => entry.status !== "cancelling");

  useEffect(() => {
    if (!getElectronApi()) return;
    const visibility = () => {
      if (document.visibilityState === "hidden") {
        setReviewing(null);
        controller.stop();
      } else {
        controller.start();
        void controller.refresh();
      }
    };
    visibility();
    const unsubscribe = onQrLoginHandoff(controller.refreshAfterHandoff);
    window.addEventListener("focus", visibility);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", visibility);
      document.removeEventListener("visibilitychange", visibility);
      controller.stop();
    };
  }, [controller]);

  if (!state.reviews.length && !state.error) return null;
  const errorMessage = state.error === "release"
    ? t("auth.qrReview.releaseFailed", { defaultValue: "The reviewed result could not be dismissed. It is still available; try acknowledging it again." })
    : t("auth.qrReview.checkFailed", { defaultValue: "Unfinished QR sign-ins could not be checked. Try again to check their cleanup results." });

  return (
    <>
      <aside className="fixed inset-x-4 bottom-4 z-40 mx-auto max-w-lg overflow-hidden rounded-sm bg-background shadow-lg">
        <StatusPanel variant={state.error ? "error" : terminal ? "warning" : "info"} action={(
          <div className="flex flex-wrap gap-2">
            {terminal && (
              <Button ref={reviewButton} variant="outline" className="h-auto min-h-9 whitespace-normal" onClick={() => setReviewing(terminal.id)}>
                {t("auth.qrReview.review", { defaultValue: "Review result" })}
              </Button>
            )}
            {state.error && (
              <Button variant="outline" className="h-auto min-h-9 whitespace-normal" disabled={state.busy} onClick={() => { void controller.refresh(); }}>
                {t("common.actions.retry", { defaultValue: "Retry" })}
              </Button>
            )}
          </div>
        )}>
          {state.error ? errorMessage : terminal
            ? t("auth.qrReview.available", { defaultValue: "A previous QR sign-in has a result to review." })
            : t("auth.qrReview.cancelling", { defaultValue: "An interrupted QR sign-in is being cancelled. Cleanup is still in progress; you can keep using Tungstn while it finishes." })}
        </StatusPanel>
      </aside>
      <Dialog open={!!review && review.status !== "cancelling"} onOpenChange={(open) => { if (!open) setReviewing(null); }}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-y-auto" onCloseAutoFocus={(event) => {
          if (reviewButton.current) {
            event.preventDefault();
            reviewButton.current.focus();
          }
        }}>
          <DialogHeader>
            <DialogTitle>{t("auth.qrReview.title", { defaultValue: "Review previous QR sign-in" })}</DialogTitle>
            <DialogDescription>
              {t("auth.qrReview.description", { defaultValue: "Check what happened and whether any cleanup needs your attention." })}
            </DialogDescription>
          </DialogHeader>
          {review && <ReviewDetails review={review} />}
          {state.error && <StatusPanel variant="error" className="mb-4">{errorMessage}</StatusPanel>}
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline" className="h-auto min-h-9 min-w-0 shrink whitespace-normal">{t("common.actions.later", { defaultValue: "Later" })}</Button>
            </DialogClose>
            <Button className="h-auto min-h-9 min-w-0 shrink whitespace-normal" disabled={state.busy} onClick={() => { if (review) void controller.acknowledge(review.id); }}>
              {t("auth.qrReview.acknowledge", { defaultValue: "I've reviewed this result" })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
