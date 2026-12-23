import { describe, expect, it, vi } from "vitest";
import { handleVerificationEvent } from "@/core/events/handlers/verification";

describe("verification event handler", () => {
  it("applies SDK-projected sessions and ignores unrelated events", () => {
    const applyVerificationSession = vi.fn();
    const session = {
      client_id: "client",
      flow: {
        other_user_id: "@alice:example.com",
        flow_id: "flow-1",
      },
      direction: "incoming" as const,
      other_device_id: "DEVICE",
      is_self_verification: true,
      room_id: null,
      event_id: null,
      state: {
        phase: "requested" as const,
        supported_methods: ["m.sas.v1"],
        available_actions: ["accept" as const, "cancel" as const],
      },
      sequence: 1,
    };

    expect(
      handleVerificationEvent(
        {
          domain: "VerificationSessionChanged",
          payload: { session },
        },
        { applyVerificationSession },
      ),
    ).toBe(true);
    expect(applyVerificationSession).toHaveBeenCalledWith(session);

    expect(
      handleVerificationEvent(
        { domain: "ClientAdded", payload: { client_id: "client" } },
        { applyVerificationSession },
      ),
    ).toBe(false);
  });
});
