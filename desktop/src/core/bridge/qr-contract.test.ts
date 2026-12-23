import { describe, expect, it } from "vitest";
import type { QrLoginOutcome, QrLoginProgress } from "@/generated/bindings";

// Keep a typed consumer even before QR presentation ships: a generated newtype
// variant previously lost its stage discriminator while Rust tests still passed.
function terminalOutcome(progress: QrLoginProgress): QrLoginOutcome | undefined {
  return progress.stage === "finished" ? progress.outcome : undefined;
}

describe("generated QR progress contract", () => {
  it("narrows terminal outcomes without treating ongoing or unknown stages as finished", () => {
    const outcome: QrLoginOutcome = {
      result: { Ok: "Cancelled" },
      local_cleanup_pending: true,
      sync_started: false,
    };

    expect(terminalOutcome({ stage: "finished", outcome })).toBe(outcome);
    expect(terminalOutcome({ stage: "showing_qr", bytes: [0, 255, 42] })).toBeUndefined();
    expect(terminalOutcome({ stage: "unknown" })).toBeUndefined();
  });
});
