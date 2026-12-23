import { takeUploadGrant } from "@/core/platform/upload-files";
import { requireElectronApi } from "@/core/platform/electron-api";
import { rethrowCommandError } from "@/core/bridge/common";
import type { ImageCrop } from "@/shared/image-encoding";

export interface PendingAvatarEdit {
  crop: ImageCrop;
  file: File;
  name: string;
}

export type AvatarSaveTarget =
  | { kind: "profile"; clientId: string }
  | { kind: "room"; clientId: string; roomId: string }
  | { kind: "space"; clientId: string; spaceId: string }
  | { kind: "profile-banner"; clientId: string }
  | { kind: "space-banner"; clientId: string; spaceId: string }
  | { kind: "member-card-background"; clientId: string };

export interface SavePendingAvatarOptions {
  skipMetadataStripping?: boolean;
}

export async function savePendingAvatar(
  target: AvatarSaveTarget,
  edit: PendingAvatarEdit,
  options?: SavePendingAvatarOptions,
): Promise<void> {
  try {
    await requireElectronApi("Avatar image service").saveAvatarImage({
      ...takeUploadGrant(edit.file),
      crop: edit.crop,
      file: edit.file,
      target,
      ...(options?.skipMetadataStripping ? { skipMetadataStripping: true } : {}),
    });
  } catch (error) {
    rethrowCommandError(error);
  }
}
