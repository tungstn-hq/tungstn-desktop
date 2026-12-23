// Browser-only create API. @types/qrcode also imports Node globals, which change
// renderer timer types. Keep this narrow declaration tied to the pinned library.
declare module "qrcode" {
  export function create(
    segments: Array<{ data: Uint8ClampedArray; mode: "byte" }>,
    options: { errorCorrectionLevel: "M" },
  ): { modules: { size: number; data: Uint8Array } };
}
