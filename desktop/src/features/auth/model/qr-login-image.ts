import { create } from "qrcode";

export interface QrLoginImage { size: number; modules: Uint8Array }

/** Explicit byte segment: converting the SDK payload to text changes non-UTF-8 bytes. */
export function encodeQrLoginImage(bytes: unknown): QrLoginImage {
  // QR version 40 at medium correction holds at most 2331 bytes.
  if (!Array.isArray(bytes) || !bytes.length || bytes.length > 2331
    || !bytes.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
    throw new Error("Invalid QR image");
  }
  const qr = create([{ data: new Uint8ClampedArray(bytes), mode: "byte" }], { errorCorrectionLevel: "M" });
  return { size: qr.modules.size, modules: new Uint8Array(qr.modules.data) };
}
