import type { MouseEvent } from "react";
import type { UploadPurpose } from "../../../electron/preload-api";
import { getElectronApi } from "./electron-api";

export const MAX_PREVIEW_IMAGE_BYTES = 64 * 1024 * 1024;
const GRANT_CACHE_TTL_MS = 59 * 60_000;

export const PREVIEWABLE_IMAGE_MIME_TYPES = new Set([
  "image/apng",
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/svg+xml",
  "image/webp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
]);

const picked = new WeakMap<File, { id: string; until: number }>();
const grantBackedOnly = new WeakSet<File>();

function shouldReadPickedFileBytes(
  purpose: UploadPurpose,
  grant: { size: number; mimeType: string },
): boolean {
  if (purpose === "avatar" || purpose === "emoticon" || purpose === "role-icon") {
    return true;
  }
  return grant.size <= MAX_PREVIEW_IMAGE_BYTES
    && PREVIEWABLE_IMAGE_MIME_TYPES.has(grant.mimeType.toLowerCase());
}

export function takeUploadGrant(file: File): { grantId?: string } {
  const grant = picked.get(file);
  picked.delete(file);
  grantBackedOnly.delete(file);
  return grant && grant.until > Date.now() ? { grantId: grant.id } : {};
}

export function peekUploadGrant(file: File): { grantId?: string } {
  const grant = picked.get(file);
  if (grant && grant.until > Date.now()) {
    return { grantId: grant.id };
  }
  picked.delete(file);
  if (grantBackedOnly.has(file)) {
    throw new Error("Selected file expired. Please re-attach it.");
  }
  return {};
}

export function hasUploadGrant(file: File): boolean {
  const grant = picked.get(file);
  return Boolean(grant && grant.until > Date.now());
}

export function registerUploadGrant(file: File, grantId: string): void {
  const previous = picked.get(file);
  if (previous && previous.id !== grantId) {
    void getElectronApi()?.discardUploadFile?.(previous.id).catch(() => {});
  }
  picked.set(file, { id: grantId, until: Date.now() + GRANT_CACHE_TTL_MS });
}

export function consumeUploadGrant(file: File): void {
  picked.delete(file);
  grantBackedOnly.delete(file);
}

export function discardUploadGrant(file: File): void {
  const grant = picked.get(file);
  picked.delete(file);
  grantBackedOnly.delete(file);
  if (grant) {
    void getElectronApi()?.discardUploadFile?.(grant.id).catch(() => {});
  }
}

export function openUploadPicker(
  event: MouseEvent<HTMLInputElement>,
  purpose: UploadPurpose,
  onFiles: (files: File[]) => void,
  onError: (message: string) => void,
) {
  const api = getElectronApi();
  if (!api?.pickUploadFiles) return;
  event.preventDefault();
  const input = event.currentTarget;
  void api.pickUploadFiles(purpose, input.multiple).then(async grants => {
    const files: File[] = [];
    let handedOff = false;
    try {
      for (const grant of grants) {
        let file: File;
        if (shouldReadPickedFileBytes(purpose, grant)) {
          let offset = 0;
          // Previewable images (<= 64 MiB) and avatars need renderer bytes for previews/cropping.
          const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
            async pull(controller) {
              if (offset >= grant.size) { controller.close(); return; }
              const bytes = await api.readPickedFileChunk(grant.grantId, offset);
              if (!bytes.byteLength || bytes.byteLength > grant.size - offset) throw new Error("Invalid file chunk");
              offset += bytes.byteLength;
              controller.enqueue(bytes);
            },
          });
          const blob = await new Response(stream).blob();
          file = new File([blob], grant.filename, { type: grant.mimeType });
        } else {
          // Non-previewable attachments and > 64 MiB images stay staged in the main process
          // without copying file bytes into renderer memory.
          file = new File([], grant.filename, { type: grant.mimeType });
          Object.defineProperty(file, "size", { value: grant.size, configurable: true });
          grantBackedOnly.add(file);
        }
        picked.set(file, { id: grant.grantId, until: Date.now() + GRANT_CACHE_TTL_MS });
        files.push(file);
      }
      if (input.isConnected && files.length) {
        handedOff = true;
        onFiles(files);
        return;
      }
    } finally {
      if (!handedOff) {
        await Promise.allSettled(grants.map(grant => api.discardUploadFile(grant.grantId)));
      }
    }
  }).catch(error => { if (input.isConnected) onError(error instanceof Error ? error.message : String(error)); });
}
