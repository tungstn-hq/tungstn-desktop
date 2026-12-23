import { dialog, type BrowserWindow } from "electron";
import { nativeI18n } from "./native-i18n";
import { cleanupNeedsReview, type SidecarStopReason, type SidecarStopResult } from "./sidecar-shutdown";

export class SidecarShutdownDialogs {
  constructor(private readonly getWindow: () => BrowserWindow | null) {}

  async waitOrForce(reason: SidecarStopReason, signal: AbortSignal): Promise<"wait" | "force"> {
    const parent = this.getWindow();
    // macOS cannot abort an unparented synchronous message box. Keep waiting
    // when no live window is available, rather than blocking process completion.
    if (!parent || parent.isDestroyed() || signal.aborted) return "wait";
    const t = nativeI18n.t.bind(nativeI18n);
    const { response } = await dialog.showMessageBox(parent, {
      type: "warning", signal,
      title: t("nativeShutdown.waitTitle", { defaultValue: "Finishing sign-in cleanup" }),
      message: reason === "quit"
        ? t("nativeShutdown.waitQuit", { defaultValue: "Tungstn is finishing cleanup before quitting." })
        : t("nativeShutdown.waitRestart", { defaultValue: "Tungstn is finishing cleanup before restarting." }),
      detail: t("nativeShutdown.waitDetail", { defaultValue: "This can take several minutes. Waiting lets Tungstn remove temporary sign-in sessions. Stopping now may leave a session active on your account or temporary data on this device." }),
      buttons: [t("nativeShutdown.keepWaiting", { defaultValue: "Keep waiting" }), t("nativeShutdown.forceStop", { defaultValue: "Stop without finishing cleanup" })],
      defaultId: 0, cancelId: 0, noLink: true,
    });
    return !signal.aborted && response === 1 ? "force" : "wait";
  }

  async review(result: SidecarStopResult): Promise<void> {
    if (!cleanupNeedsReview(result)) return;
    const t = nativeI18n.t.bind(nativeI18n);
    const details: string[] = [];
    if (!result.report || !result.report.qr_drain_complete || result.forced) {
      details.push(t("nativeShutdown.unknownDetail", { defaultValue: "Tungstn could not confirm that sign-in cleanup finished. A temporary session may still be active on your account, and local cleanup may be incomplete. Use another signed-in device to review and remove unwanted sessions." }));
    } else {
      if (result.report.remote_cleanup_failed) details.push(t("nativeShutdown.remoteDetail", { defaultValue: "A temporary sign-in session could not be removed from your account. Use another signed-in device to review and remove unwanted sessions." }));
      if (result.report.local_cleanup_pending) details.push(t("nativeShutdown.localDetail", { defaultValue: "Some temporary data could not be removed from this device. Tungstn will retry local cleanup the next time it starts." }));
    }
    const options = {
      type: "warning" as const,
      title: t("nativeShutdown.reviewTitle", { defaultValue: "Sign-in cleanup needs attention" }),
      message: t("nativeShutdown.reviewMessage", { defaultValue: "Review this result before continuing." }),
      detail: details.join("\n\n"), buttons: [t("nativeShutdown.acknowledge", { defaultValue: "I understand" })], defaultId: 0, cancelId: 0, noLink: true,
    };
    const parent = this.getWindow();
    if (parent && !parent.isDestroyed()) await dialog.showMessageBox(parent, options);
    else await dialog.showMessageBox(options);
  }
}
