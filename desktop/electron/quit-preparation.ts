export type QuitIntent = "quit" | "update" | "relaunch" | "ordinary";
export type DraftFlushMode = "flush" | "freeze" | "resume" | "resume-core";

interface QuitPorts {
  rendererAvailable(): boolean;
  flushDrafts(mode: DraftFlushMode): Promise<boolean>;
  drain(): Promise<void>;
  stopCore(): Promise<void>;
  resumeCore(): Promise<void>;
  finish(intent: QuitIntent): Promise<() => void>;
  report(error: unknown): void;
}

export class QuitPreparation {
  private operation?: Promise<void>;
  private final = false;
  get busy() { return !!this.operation; }
  get mayCloseWindow() { return this.final; }

  constructor(private readonly ports: QuitPorts) {}

  request(intent: QuitIntent): Promise<void> {
    if (this.final) return Promise.resolve();
    return this.operation ??= this.prepare(intent).finally(() => { this.operation = undefined; });
  }

  private async prepare(intent: QuitIntent) {
    let stopped = false;
    const save = async (mode: "flush" | "freeze") => {
      if (this.ports.rendererAvailable()) {
        if (await this.ports.flushDrafts(mode)) return;
        if (this.ports.rendererAvailable()) throw new Error("drafts");
      }
      // A failed document can have no live editor to acknowledge. Ordinary Quit must still work.
      if (intent === "update" || intent === "relaunch") {
        throw new Error(
          intent === "update"
            ? "Update request lost its renderer"
            : "Relaunch request lost its renderer",
        );
      }
      intent = "ordinary";
    };
    try {
      await save("flush");
      await this.ports.drain();
      stopped = true;
      await this.ports.stopCore();
      await save("freeze");
      const commit = await this.ports.finish(intent);
      this.final = true;
      commit();
    } catch (error) {
      this.final = false;
      let failure = error;
      try { if (stopped) await this.ports.resumeCore(); }
      catch (recoveryError) { failure = recoveryError; }
      try { await this.ports.flushDrafts("resume"); }
      finally { this.ports.report(failure); }
    }
  }
}
