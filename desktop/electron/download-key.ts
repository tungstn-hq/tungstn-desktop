// Account names are percent encoded so a key can also travel as one URL path
// component. Canonical decoding ensures one unambiguous registry identity.
export function scopedDownloadKey(clientId: string, digest: string): string {
  return `${encodeURIComponent(clientId)}~${digest}`;
}

export function downloadKeyClientId(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 5000) return null;
  const split = value.lastIndexOf("~");
  if (split < 1 || !/^(?:sha256:[a-f0-9]{64}|fnv1a:[a-f0-9]{8})$/.test(value.slice(split + 1))) return null;
  try {
    const escaped = value.slice(0, split);
    const id = decodeURIComponent(escaped);
    return id && id.length <= 512 && encodeURIComponent(id) === escaped ? id : null;
  } catch { return null; }
}
