import { describe, expect, it } from "vitest";
import { formatMessageNotificationTitle } from "./notification-format";

const basePayload = {
  sender_name: "Alice",
  room_name: "General",
  is_direct: false,
};

describe("formatMessageNotificationTitle", () => {
  it("uses only the sender for a 1:1 direct message with the same room label", () => {
    expect(
      formatMessageNotificationTitle({
        ...basePayload,
        sender_name: "Henk",
        room_name: "Henk",
        is_direct: true,
      }),
    ).toBe("Henk");
  });

  it("keeps room context for regular room messages and mentions", () => {
    expect(formatMessageNotificationTitle(basePayload)).toBe(
      "Alice in General",
    );
  });

  it("keeps room context for named multi-person direct rooms", () => {
    expect(
      formatMessageNotificationTitle({
        ...basePayload,
        room_name: "Alice, Bob, Carol",
        is_direct: true,
      }),
    ).toBe("Alice in Alice, Bob, Carol");
  });

  it("avoids empty label separators for partial payloads", () => {
    expect(
      formatMessageNotificationTitle({
        ...basePayload,
        sender_name: "",
      }),
    ).toBe("General");

    expect(
      formatMessageNotificationTitle({
        ...basePayload,
        room_name: "",
      }),
    ).toBe("Alice");

    expect(
      formatMessageNotificationTitle({
        ...basePayload,
        sender_name: "",
        room_name: "",
      }),
    ).toBe("New message");
  });
});
