import { nativeImage, type NativeImage } from "electron";
import { runRemoteImage } from "./remote-image-service";
import type { CoreCommandId } from "./core-command-ids";

const AVATAR_FETCH_TIMEOUT_MS = 1_500;
const MAX_AVATAR_BASE64_LENGTH = 8 * 1024 * 1024;
const MXC_PREFIX = "mxc://";

type SidecarInvoke = (
  command: CoreCommandId,
  args: unknown,
) => Promise<unknown>;

export type NotificationAvatarPresentation =
  | "attachment"
  | "linux-icon"
  | "windows-app-logo";

export interface NotificationAvatarPlatformPlan {
  presentation: NotificationAvatarPresentation;
  size: number;
}

interface NotificationAvatarRequest {
  avatarUrl: string | null;
  clientId: string;
  platform?: NodeJS.Platform;
  sidecarInvoke: SidecarInvoke;
  timeoutMs?: number;
}

interface MediaThumbnailResponse {
  data: string;
  mimeType: string | null;
}

export function notificationAvatarPlatformPlan(
  platform: NodeJS.Platform,
): NotificationAvatarPlatformPlan | null {
  switch (platform) {
    case "darwin":
      // Electron maps Notification.icon to a UNNotificationAttachment.
      return { presentation: "attachment", size: 256 };
    case "linux":
      // Linux notification daemons render Notification.icon directly.
      return { presentation: "linux-icon", size: 96 };
    case "win32":
      // Electron maps Notification.icon to the Windows app-logo override.
      return { presentation: "windows-app-logo", size: 96 };
    default:
      return null;
  }
}

export async function resolveNotificationAvatarIcon(
  request: NotificationAvatarRequest,
): Promise<NativeImage | null> {
  const plan = notificationAvatarPlatformPlan(
    request.platform ?? process.platform,
  );
  if (!plan || !isMatrixContentUri(request.avatarUrl)) return null;

  try {
    const rawResponse = await withTimeout(
      request.sidecarInvoke("fetch_media_thumbnail", {
        animated: false,
        clientId: request.clientId,
        height: plan.size,
        method: "crop",
        url: request.avatarUrl,
        width: plan.size,
      }),
      request.timeoutMs ?? AVATAR_FETCH_TIMEOUT_MS,
    );
    const response = parseMediaThumbnailResponse(rawResponse);
    if (!response) return null;

    const sourceBytes = decodeBase64(response.data);
    if (!sourceBytes) return null;

    const bitmap = await runRemoteImage({ kind: "avatar", size: plan.size }, sourceBytes);
    const icon = nativeImage.createFromBitmap(bitmap, { width: plan.size, height: plan.size });
    return icon.isEmpty() ? null : icon;
  } catch {
    // Avatar presentation is optional. Omitting the icon makes every
    // supported OS fall back to Tungstn's registered application icon.
    return null;
  }
}

function isMatrixContentUri(value: string | null): value is string {
  return value?.startsWith(MXC_PREFIX) === true;
}

function parseMediaThumbnailResponse(
  value: unknown,
): MediaThumbnailResponse | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.data !== "string" ||
    candidate.data.length === 0 ||
    candidate.data.length > MAX_AVATAR_BASE64_LENGTH ||
    !(
      candidate.mimeType === null ||
      candidate.mimeType === undefined ||
      typeof candidate.mimeType === "string"
    )
  ) {
    return null;
  }
  return {
    data: candidate.data,
    mimeType:
      typeof candidate.mimeType === "string" ? candidate.mimeType : null,
  };
}

function decodeBase64(value: string): Buffer | null {
  const bytes = Buffer.from(value, "base64");
  return bytes.byteLength === 0 ? null : bytes;
}

async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error("Notification avatar fetch timed out")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}
