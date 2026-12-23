import type { QrLoginProgress } from "@/generated/bindings";
import { claimLiveQrLogin, handoffQrLogin } from "./qr-login-handoff";
import { encodeQrLoginImage, type QrLoginImage } from "./qr-login-image";

export type QrLoginView =
  | { stage: "idle" | "starting" | "confirm_code" | "submitted" | "receiving_secrets" | "ended" | "closed" | "paused"
    | "continuing" | "continue_failed" | "unavailable" | "continued" }
  | { stage: "showing_qr"; image: QrLoginImage }
  | { stage: "waiting_for_approval"; userCode: string };

export interface QrLoginFlowState {
  view: QrLoginView;
  error: "start" | "check" | "code" | "invalid_code" | "unsupported_progress" | "continuation" | null;
}

interface Transport {
  begin: (url: string) => Promise<string>;
  status: (id: string) => Promise<QrLoginProgress>;
  submit: (id: string, code: number) => Promise<void>;
  cancel: (id: string) => Promise<void>;
  continueAccount: (id: string) => Promise<"continued" | "unavailable" | "cancelled">;
}

/** Owns only active presentation. Terminal results belong to the persistent native review lease. */
export class QrLoginFlowController {
  private state: QrLoginFlowState = { view: { stage: "idle" }, error: null };
  private listeners = new Set<() => void>();
  private generation = 0;
  private active = false;
  private attemptId: string | null = null;
  private submitted = false;
  private query = 0;
  private checking = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly transport: Transport) {}

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  activate = () => {
    this.active = true;
    this.generation += 1;
    this.submitted = false;
    this.update({ view: { stage: "idle" }, error: null });
  };

  begin = async (url: string) => {
    if (!this.active || this.attemptId || this.state.view.stage !== "idle") return;
    const generation = this.generation;
    this.update({ view: { stage: "starting" }, error: null });
    try {
      const id = await this.transport.begin(url);
      if (!this.current(generation)) { void this.abandon(id); return; }
      this.attemptId = id;
      claimLiveQrLogin(id);
      await this.refresh();
    } catch {
      // Native reconciles and cancels orphaned leases if the begin reply is lost.
      handoffQrLogin();
      if (this.current(generation)) this.update({ view: { stage: "idle" }, error: "start" });
    }
  };

  refresh = async () => {
    if (!this.active || !this.attemptId || this.checking
      || this.state.view.stage === "continuing" || this.state.view.stage === "continue_failed") return;
    clearTimeout(this.timer);
    const generation = this.generation;
    const query = ++this.query;
    this.checking = true;
    try {
      const progress = await this.transport.status(this.attemptId);
      if (!this.current(generation) || query !== this.query) return;
      await this.accept(progress);
    } catch {
      if (this.current(generation) && query === this.query) {
        // A failed status read must not leave an old QR or approval code visible.
        this.update({ view: { stage: "paused" }, error: "check" });
      }
    } finally {
      if (this.current(generation) && query === this.query) this.checking = false;
    }
  };

  submitCode = async (text: string) => {
    if (!this.active || !this.attemptId || this.submitted || this.state.view.stage !== "confirm_code") return;
    if (!/^[0-9]{2}$/.test(text)) {
      this.update({ ...this.state, error: "invalid_code" });
      return;
    }
    this.submitted = true; // A rejected transport reply does not prove the one-shot code was unused.
    const generation = this.generation;
    const id = this.attemptId;
    ++this.query;
    this.checking = false;
    clearTimeout(this.timer);
    this.update({ view: { stage: "submitted" }, error: null });
    try {
      await this.transport.submit(id, Number(text));
    } catch {
      if (this.current(generation)) this.update({ view: { stage: "submitted" }, error: "code" });
    }
    if (this.current(generation)) await this.refresh();
  };

  clearCodeError = () => {
    if (this.active && this.state.view.stage === "confirm_code" && this.state.error === "invalid_code") {
      this.update({ ...this.state, error: null });
    }
  };

  retryContinuation = async () => {
    if (this.active && this.attemptId && this.state.view.stage === "continue_failed") await this.continueAccount();
  };

  stop = () => {
    const id = this.attemptId;
    this.attemptId = null;
    this.active = false;
    this.generation += 1;
    ++this.query;
    this.checking = false;
    clearTimeout(this.timer);
    this.update({ view: { stage: "closed" }, error: null });
    if (id) void this.abandon(id);
  };

  private current(generation: number) { return this.active && generation === this.generation; }

  private async abandon(id: string) {
    try {
      const cancellation = this.transport.cancel(id);
      handoffQrLogin(id);
      await cancellation;
    } catch { /* Native retains and retries failed cancellation. */ }
    finally { handoffQrLogin(id); }
  }

  private async accept(progress: QrLoginProgress) {
    let view: QrLoginView;
    switch (progress?.stage) {
      case "starting": view = { stage: this.submitted ? "submitted" : "starting" }; break;
      case "showing_qr":
        if (this.submitted) { view = { stage: "submitted" }; break; }
        try { view = { stage: "showing_qr", image: encodeQrLoginImage(progress.bytes) }; }
        catch { this.unsupported(); return; }
        break;
      case "confirm_code": view = { stage: this.submitted ? "submitted" : "confirm_code" }; break;
      case "waiting_for_approval":
        if (typeof progress.user_code !== "string" || !progress.user_code.trim()
          || progress.user_code.length > 256 || /[\u0000-\u001f\u007f]/.test(progress.user_code)) {
          this.unsupported(); return;
        }
        view = { stage: "waiting_for_approval", userCode: progress.user_code };
        break;
      case "receiving_secrets": view = { stage: "receiving_secrets" }; break;
      case "finished": case "cancelling": {
        const result = progress.stage === "finished" ? progress.outcome?.result : null;
        const ok = result && typeof result === "object" && "Ok" in result ? result.Ok : null;
        if (ok && typeof ok === "object" && ("Success" in ok || "AlreadyLoggedIn" in ok)) {
          await this.continueAccount();
        } else this.finish("ended");
        return;
      }
      default: this.unsupported(); return;
    }
    const error = view.stage === "submitted" && this.state.error === "code" ? "code"
      : view.stage === "confirm_code" && this.state.error === "invalid_code" ? "invalid_code" : null;
    this.update({ view, error });
    this.timer = setTimeout(() => { void this.refresh(); }, 1_000);
  }

  private async continueAccount() {
    const id = this.attemptId;
    if (!id) return;
    const generation = this.generation;
    this.update({ view: { stage: "continuing" }, error: null });
    try {
      // Neither the terminal client ID nor its sync flag is selection authority.
      const result = await this.transport.continueAccount(id);
      if (!this.current(generation)) return;
      if (result === "cancelled") this.stop();
      else this.finish(result === "continued" ? "continued" : "unavailable");
    } catch {
      if (this.current(generation)) this.update({ view: { stage: "continue_failed" }, error: "continuation" });
    }
  }

  private finish(stage: "ended" | "continued" | "unavailable") {
    const id = this.attemptId;
    this.attemptId = null;
    this.update({ view: { stage }, error: null });
    if (id) handoffQrLogin(id);
  }

  private unsupported() {
    this.stop();
    this.update({ view: { stage: "closed" }, error: "unsupported_progress" });
  }

  private update(state: QrLoginFlowState) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}
