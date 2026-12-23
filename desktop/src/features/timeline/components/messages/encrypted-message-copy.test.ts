import { createInstance } from "i18next";
import { describe, expect, it } from "vitest";
import type { TimelineEventData } from "@/core/types";
import { encryptedMessageCopy } from "./encrypted-message-copy";

type EncryptedContent = Extract<TimelineEventData["content"], { type: "Encrypted" }>;

describe("encryptedMessageCopy", () => {
  it("localizes the full explanation and action, without using diagnostic text", async () => {
    const i18n = createInstance();
    await i18n.init({ lng: "nl", fallbackLng: false });
    i18n.addResource("nl", "translation", "timeline.message.encrypted.title", "Bericht niet beschikbaar");
    i18n.addResource("nl", "translation", "timeline.message.encrypted.confirmDevice", "Bevestig dit apparaat.");
    i18n.addResource("nl", "translation", "timeline.message.encrypted.reviewDevice", "Apparaat controleren");
    expect(encryptedMessageCopy({
      type: "Encrypted", reason: "untrusted diagnostic", cause: "own_device_unverified",
    }, i18n.t)).toEqual({
      title: "Bericht niet beschikbaar", description: "Bevestig dit apparaat.", actionLabel: "Apparaat controleren",
    });
  });

  it("keeps absent, future and malformed causes safe even when legacy text suggests a security action", async () => {
    const i18n = createInstance();
    await i18n.init({ lng: "en", fallbackLng: false });
    for (const cause of [undefined, null, "future_cause", { code: "own_device_unverified" }]) {
      const copy = encryptedMessageCopy({
        type: "Encrypted", reason: "Waiting for encryption keys; verify this device", cause,
      } as EncryptedContent, i18n.t);
      expect(copy.description).toContain("cannot be decrypted");
      expect(copy.description).not.toContain("Waiting");
      expect(copy.description).not.toContain("verify this device");
      expect(copy.actionLabel).toBeNull();
    }
  });
});
