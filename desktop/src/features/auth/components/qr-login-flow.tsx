import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusPanel } from "@/components/ui/status-panel";
import { beginQrLogin, cancelQrLogin, qrLoginStatus, submitQrLoginCode } from "@/core/bridge/qr-login";
import { reserveQrLoginPresentation } from "@/stores/client-store";
import { QrLoginFlowController, type QrLoginFlowState } from "../model/qr-login-flow";
import type { QrLoginImage } from "../model/qr-login-image";

function QrImage({ image, label }: { image: QrLoginImage; label: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const size = (image.size + 8) * 4;
  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext("2d");
    if (!element || !context) return;
    // Fixed high contrast and a four-module quiet zone in either app theme.
    context.fillStyle = "white";
    context.fillRect(0, 0, size, size);
    context.fillStyle = "black";
    for (let row = 0; row < image.size; row += 1) {
      for (let column = 0; column < image.size; column += 1) {
        if (image.modules[row * image.size + column]) context.fillRect((column + 4) * 4, (row + 4) * 4, 4, 4);
      }
    }
    return () => { context.clearRect(0, 0, size, size); };
  }, [image, size]);
  return <canvas ref={canvas} width={size} height={size} role="img" aria-label={label}
    className="mx-auto block h-auto max-w-full [image-rendering:pixelated]" />;
}

function FlowError({ error }: { error: QrLoginFlowState["error"] }) {
  const { t } = useTranslation();
  if (!error || error === "invalid_code") return null;
  function message() {
    switch (error) {
      case "start": return t("auth.qrFlow.startFailed", { defaultValue: "The QR sign-in could not start. Try again, or return to password or browser sign-in. Any unfinished attempt remains available for cleanup review." });
      case "check": return t("auth.qrFlow.checkFailed", { defaultValue: "Progress could not be checked, so the QR and approval code have been hidden. Retry checking, or cancel this sign-in." });
      case "code": return t("auth.qrFlow.codeUnconfirmed", { defaultValue: "Delivery of the check code could not be confirmed. It will not be sent again. Wait for progress, or cancel and start a new sign-in." });
      case "continuation": return t("auth.qrFlow.continueFailed", { defaultValue: "Sign-in finished, but Tungstn could not check whether that account is still available. Retry opening it, or return to sign-in and review the result." });
      default: return t("auth.qrFlow.unsupportedProgress", { defaultValue: "This sign-in returned progress Tungstn could not display. Cancellation has been requested. Review its cleanup result when available, or use password or browser sign-in." });
    }
  }
  return <StatusPanel variant="error">{message()}</StatusPanel>;
}

export default function QrLoginFlow({ rendezvousUrl, onClose }: { rendezvousUrl: string; onClose: () => void }) {
  const { t } = useTranslation();
  const ownership = useRef<ReturnType<typeof reserveQrLoginPresentation> | null>(null);
  const [controller] = useState(() => new QrLoginFlowController({
    begin: beginQrLogin, status: qrLoginStatus, submit: submitQrLoginCode, cancel: cancelQrLogin,
    continueAccount: (id) => ownership.current?.continueAccount(id) ?? Promise.resolve("cancelled"),
  }));
  const { view, error } = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const [code, setCode] = useState("");
  const codeId = useId();
  const codeInput = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const previousStage = useRef(view.stage);

  useEffect(() => {
    const reservation = reserveQrLoginPresentation();
    ownership.current = reservation;
    controller.activate();
    const stop = () => {
      // A response can already be queued in this renderer when visibility or
      // navigation changes. Revoke store selection as well as presentation.
      reservation.signal.removeEventListener("abort", stop);
      reservation.release();
      setCode("");
      controller.stop();
    };
    const visibility = () => { if (document.visibilityState === "hidden") stop(); };
    reservation.signal.addEventListener("abort", stop);
    document.addEventListener("visibilitychange", visibility);
    visibility();
    heading.current?.focus();
    return () => {
      reservation.signal.removeEventListener("abort", stop);
      document.removeEventListener("visibilitychange", visibility);
      controller.stop();
      reservation.release();
      ownership.current = null;
    };
  }, [controller]);

  useEffect(() => {
    if (view.stage === "confirm_code") codeInput.current?.focus();
    else {
      setCode("");
      if (previousStage.current === "confirm_code" && document.visibilityState !== "hidden") heading.current?.focus();
    }
    previousStage.current = view.stage;
  }, [view.stage]);

  const ended = ["ended", "closed", "unavailable", "continued", "continue_failed"].includes(view.stage);
  return (
    <section className="space-y-4" aria-labelledby={`${codeId}-title`}>
      <h2 ref={heading} id={`${codeId}-title`} tabIndex={-1} className="text-lg font-semibold outline-none">
        {t("auth.qrFlow.title", { defaultValue: "Sign in with another device" })}
      </h2>
      <p className="text-sm text-muted-foreground">
        {t("auth.qrFlow.peer", { defaultValue: "Use a compatible app where you are already signed in. That device chooses the account and its server. The connection server only helps the two devices meet." })}
      </p>
      {view.stage === "idle" && <>
        <StatusPanel variant="warning">
          {t("auth.qrFlow.preview", { defaultValue: "Development preview: a compatible scanning app is still being qualified. After sign-in, Tungstn checks that the account is still available and opens device security setup when needed." })}
        </StatusPanel>
        <p className="break-words text-sm text-muted-foreground">
          {t("auth.qrFlow.server", { defaultValue: "Connection server: {{server}}", server: new URL(rendezvousUrl).host })}
        </p>
        <Button className="h-auto min-h-9 w-full whitespace-normal" onClick={() => { void controller.begin(rendezvousUrl); }}>
          {t("auth.qrFlow.show", { defaultValue: "Show QR code" })}
        </Button>
      </>}
      {view.stage === "starting" && <StatusPanel>{t("auth.qrFlow.starting", { defaultValue: "Preparing a QR code…" })}</StatusPanel>}
      {view.stage === "showing_qr" && <>
        <StatusPanel>{t("auth.qrFlow.scan", { defaultValue: "Scan this code with your signed-in app. Only scan it for your own account." })}</StatusPanel>
        <QrImage image={view.image} label={t("auth.qrFlow.image", { defaultValue: "QR code for signing in from your other device" })} />
      </>}
      {view.stage === "confirm_code" && <form className="space-y-3" onSubmit={(event) => {
        event.preventDefault();
        void controller.submitCode(code);
        if (/^[0-9]{2}$/.test(code)) setCode("");
      }}>
        <Label htmlFor={codeId}>{t("auth.qrFlow.codeLabel", { defaultValue: "Two-digit check code" })}</Label>
        <p id={`${codeId}-hint`} className="text-sm text-muted-foreground">
          {t("auth.qrFlow.codeHint", { defaultValue: "Enter the code shown on your other device. A wrong code ends this sign-in; cancel if you did not scan the QR code yourself." })}
        </p>
        <Input ref={codeInput} id={codeId} type="text" inputMode="numeric" autoComplete="off"
          spellCheck={false} value={code} onChange={(event) => { setCode(event.target.value); controller.clearCodeError(); }}
          aria-invalid={error === "invalid_code"} aria-describedby={`${codeId}-hint${error === "invalid_code" ? ` ${codeId}-error` : ""}`} />
        {error === "invalid_code" && <p id={`${codeId}-error`} role="alert" className="text-sm text-destructive">
          {t("auth.qrFlow.codeInvalid", { defaultValue: "Enter exactly two digits, including any leading zero." })}
        </p>}
        <Button type="submit" className="h-auto min-h-9 w-full whitespace-normal">
          {t("auth.qrFlow.submit", { defaultValue: "Confirm check code" })}
        </Button>
      </form>}
      {view.stage === "submitted" && <StatusPanel>{t("auth.qrFlow.submitted", { defaultValue: "Waiting for your other device…" })}</StatusPanel>}
      {view.stage === "waiting_for_approval" && <>
        <StatusPanel>{t("auth.qrFlow.approve", { defaultValue: "Finish approving this sign-in on your other device. Check this approval code if that app asks for it." })}</StatusPanel>
        <p className="select-text break-all text-center font-mono text-xl">{view.userCode}</p>
      </>}
      {view.stage === "receiving_secrets" && <StatusPanel>{t("auth.qrFlow.receiving", { defaultValue: "Your devices are transferring the keys for encrypted chats. Waiting for sign-in to finish…" })}</StatusPanel>}
      {view.stage === "continuing" && <StatusPanel>{t("auth.qrFlow.continuing", { defaultValue: "Checking the signed-in account before opening it…" })}</StatusPanel>}
      {view.stage === "continued" && <StatusPanel>{t("auth.qrFlow.continued", { defaultValue: "The account is open. Device security is checked separately; the sign-in result remains available for review." })}</StatusPanel>}
      {view.stage === "unavailable" && <StatusPanel variant="warning">{t("auth.qrFlow.unavailable", { defaultValue: "That sign-in can no longer open an account. It may have been signed out or replaced. Return to sign-in to choose an available account or sign in again; the previous result remains available for review." })}</StatusPanel>}
      {view.stage === "ended" && <StatusPanel>{t("auth.qrFlow.ended", { defaultValue: "This attempt has ended. Open Review result to check what happened and whether any cleanup needs attention." })}</StatusPanel>}
      {view.stage === "closed" && !error && <StatusPanel>{t("auth.qrFlow.closed", { defaultValue: "This QR screen is no longer active. Any unfinished sign-in has been sent for cancellation; its cleanup result remains available for review." })}</StatusPanel>}
      <FlowError error={error} />
      {error === "check" && <Button variant="outline" className="h-auto min-h-9 whitespace-normal" onClick={() => { void controller.refresh(); }}>
        {t("auth.qrFlow.retryCheck", { defaultValue: "Retry checking" })}
      </Button>}
      {error === "continuation" && <Button className="h-auto min-h-9 w-full whitespace-normal" onClick={() => { void controller.retryContinuation(); }}>
        {t("auth.qrFlow.retryContinue", { defaultValue: "Retry opening account" })}
      </Button>}
      {!ended && <p className="text-sm text-muted-foreground">
        {t("auth.qrFlow.cancelHint", { defaultValue: "Cancel stops this sign-in. Removing an unused session may take longer; review its cleanup result when it is available." })}
      </p>}
      <Button variant="outline" className="h-auto min-h-9 w-full whitespace-normal" onClick={() => { ownership.current?.release(); controller.stop(); onClose(); }}>
        {ended || view.stage === "idle" ? t("auth.qrFlow.back", { defaultValue: "Back to sign-in" }) : t("common.actions.cancel", { defaultValue: "Cancel" })}
      </Button>
    </section>
  );
}
