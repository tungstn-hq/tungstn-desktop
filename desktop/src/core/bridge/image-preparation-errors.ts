import i18next from "i18next";
import type { CommandErrorCode } from "@/generated/bindings";

export function imagePreparationErrorMessage(code: CommandErrorCode | null): string | null {
  switch (code) {
    case "ImageUnsupported": return i18next.t("uploads.images.unsupported", { defaultValue: "This image format or variant cannot have its metadata removed yet. Choose a JPEG, PNG, WebP, TIFF or BMP image, or a GIF (uploaded unchanged)." });
    case "ImageInvalid": return i18next.t("uploads.images.invalid", { defaultValue: "This image is damaged or has conflicting metadata. Choose another image." });
    case "ImageTooLarge": return i18next.t("uploads.images.tooLarge", { defaultValue: "This image is too large to prepare. Choose an image smaller than 64 MiB." });
    case "EmoticonTooLarge": return i18next.t("uploads.emoticons.tooLarge", { defaultValue: "Emoji and sticker images cannot exceed 8 MiB." });
    case "ImagePreparationUnavailable": return i18next.t("uploads.images.unavailable", { defaultValue: "The image preparation tool is unavailable. Restart or reinstall Tungstn and try again." });
    case "ImagePreparationFailed": return i18next.t("uploads.images.failed", { defaultValue: "Image metadata could not be removed. Try again or choose another image." });
    case "ImagePreparationTimeout": return i18next.t("uploads.images.timeout", { defaultValue: "Image preparation took too long. Try a smaller image." });
    case "ImagePreparationBusy": return i18next.t("uploads.images.busy", { defaultValue: "Too many images are being prepared. Wait and try again." });
    case "ImagePreparationCancelled": return i18next.t("uploads.images.cancelled", { defaultValue: "Image preparation was cancelled." });
    default: return null;
  }
}

export function canBypassImageMetadataStripping(
  code: CommandErrorCode | null,
  options?: { allowTooLarge?: boolean },
): boolean {
  switch (code) {
    case "ImageUnsupported":
    case "ImageInvalid":
    case "ImagePreparationUnavailable":
    case "ImagePreparationFailed":
    case "ImagePreparationTimeout":
    case "ImagePreparationBusy":
      return true;
    case "ImageTooLarge":
      return options?.allowTooLarge === true;
    default:
      return false;
  }
}

export function commandErrorCode(value: unknown): CommandErrorCode | null {
  switch (value) {
    case "InvalidRecoveryKey":
    case "MatrixTooLarge":
    case "ImageUnsupported":
    case "ImageInvalid":
    case "ImageTooLarge":
    case "EmoticonTooLarge":
    case "ImagePreparationUnavailable":
    case "ImagePreparationFailed":
    case "ImagePreparationTimeout":
    case "ImagePreparationBusy":
    case "ImagePreparationCancelled":
    case "RoomJoinCancelled":
    case "VoipExternalFocusConsentRequired":
    case "VoipJoinPermissionDenied":
    case "SoundboardPolicyDisabled":
    case "SoundboardExternalSoundsDisallowed":
    case "SoundboardPublishDataDenied":
    case "SoundboardPayloadTooLarge":
    case "SoundboardUnsupportedAudio":
    case "SoundboardHashMismatch":
    case "SoundboardStateLimitExceeded": return value;
    default: return null;
  }
}
