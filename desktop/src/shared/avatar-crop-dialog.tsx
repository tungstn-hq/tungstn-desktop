import { cn } from "@/lib/utils";
import type { PendingAvatarEdit } from "@/shared/avatar-image-service";
import { ImageCropDialog, ImageEditPreview } from "@/shared/image-crop-dialog";

const AVATAR_ASPECT_RATIO = 1;

interface AvatarCropDialogProps {
  confirmLabel?: string;
  description: string;
  file: File | null;
  onCancel: () => void;
  onConfirm: (edit: PendingAvatarEdit) => void;
  shape: "round" | "square";
  title: string;
}

export function AvatarCropDialog({
  confirmLabel,
  description,
  file,
  onCancel,
  onConfirm,
  shape,
  title,
}: AvatarCropDialogProps) {
  return (
    <ImageCropDialog
      aspectRatio={AVATAR_ASPECT_RATIO}
      confirmLabel={confirmLabel}
      description={description}
      dialogClassName="max-w-sm p-0"
      file={file}
      frameClassName={cn(
        "mx-auto aspect-square size-64 max-w-full",
        shape === "round" ? "rounded-full" : "rounded-[28%]",
      )}
      onCancel={onCancel}
      onConfirm={onConfirm}
      title={title}
    />
  );
}

export function AvatarEditPreview({
  "aria-label": ariaLabel,
  className,
  edit,
}: {
  "aria-label": string;
  className?: string;
  edit: PendingAvatarEdit;
}) {
  return (
    <ImageEditPreview
      aria-label={ariaLabel}
      aspectRatio={AVATAR_ASPECT_RATIO}
      className={className}
      edit={edit}
    />
  );
}
