import type { TFunction } from "i18next";
import type { TimelineEventData } from "@/core/types";

type EncryptedContent = Extract<TimelineEventData["content"], { type: "Encrypted" }>;

// A cause can suggest opening setup, never a trust change or a send retry.
// The shared setup host reads fresh capabilities for the active account.
export function encryptedMessageCopy(content: EncryptedContent, t: TFunction) {
  let description: string;
  let reviewDevice = false;
  switch (content.cause) {
    case "missing_room_key":
      description = t("timeline.message.encrypted.missingKey", {
        defaultValue: "This device does not have the key for this message. It may become available from another device or a backup.",
      });
      break;
    case "sent_before_we_joined":
      description = t("timeline.message.encrypted.beforeJoin", {
        defaultValue: "This message was sent before you joined. Its encryption key is not available to you.",
      });
      break;
    case "history_unavailable":
      description = t("timeline.message.encrypted.historyUnavailable", {
        defaultValue: "This device does not have the key for this older message, and no key backup is available. It may still be readable on an older device.",
      });
      break;
    case "own_device_unverified":
      description = t("timeline.message.encrypted.confirmDevice", {
        defaultValue: "Confirm this device using another signed-in device or your recovery key to access available message history.",
      });
      reviewDevice = true;
      break;
    case "withheld_for_unverified_device":
      description = t("timeline.message.encrypted.withheldUnverified", {
        defaultValue: "The sender did not share this message's key because this device did not meet their security requirements. Review your device setup; this may not restore this older message.",
      });
      reviewDevice = true;
      break;
    case "withheld_by_sender":
      description = t("timeline.message.encrypted.withheld", {
        defaultValue: "The sender's device did not share the key for this message. You can ask the sender to check their device and send a new message.",
      });
      break;
    case "sender_identity_changed":
      description = t("timeline.message.encrypted.identityChanged", {
        defaultValue: "The sender's identity is no longer verified. Confirm their identity through a trusted way before trusting new messages.",
      });
      break;
    case "sender_device_unsigned":
      description = t("timeline.message.encrypted.unsignedSender", {
        defaultValue: "The sender has not confirmed this sending device. Ask them to complete device setup in their app and send a new message.",
      });
      break;
    case "sender_device_unknown":
      description = t("timeline.message.encrypted.unknownSender", {
        defaultValue: "The sending device could not be securely identified. This can also happen with imported history. Ask the sender to check their device and send a new message.",
      });
      break;
    case "unsupported_encryption":
      description = t("timeline.message.encrypted.unsupported", {
        defaultValue: "This message uses encryption this app cannot read. Check for an app update or ask the sender to send a new message.",
      });
      break;
    default:
      // Old, unknown, or malformed causes do not establish that keys are missing.
      // Do not render arbitrary legacy/server diagnostic text or parse it for actions.
      description = t("timeline.message.encrypted.unknown", {
        defaultValue: "This message cannot be decrypted on this device. You can check another signed-in device or ask the sender to send a new message.",
      });
  }
  return {
    title: t("timeline.message.encrypted.title", { defaultValue: "Encrypted message unavailable" }),
    description,
    actionLabel: reviewDevice
      ? t("timeline.message.encrypted.reviewDevice", { defaultValue: "Review device setup" })
      : null,
  };
}
