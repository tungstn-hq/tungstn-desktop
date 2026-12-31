export const MAX_MXC_SERVER_NAME_LEN = 249;
export const MAX_MXC_MEDIA_ID_LEN = 255;

const DNS_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

function isValidMxcPort(port: string): boolean {
  if (port === "0") return true;
  if (!/^[1-9][0-9]{0,4}$/.test(port)) return false;
  return Number(port) <= 65535;
}

function isValidDnsOrIpv4Host(host: string): boolean {
  const labels = host.split(".");
  for (const label of labels) {
    if (label.length === 0 || label.length > 63 || !DNS_LABEL_RE.test(label)) {
      return false;
    }
  }
  if (labels.every((label) => /^[0-9]+$/.test(label))) {
    if (labels.length !== 4) return false;
    return labels.every(
      (octet) => (octet === "0" || !octet.startsWith("0")) && Number(octet) <= 255,
    );
  }
  return true;
}

// Ruma's MXC grammar uses a Matrix server name and an opaque, non-empty media ID.
export function isMxcUrl(value: string | null | undefined): value is string {
  if (typeof value !== "string") return false;
  const match =
    /^mxc:\/\/(([a-zA-Z0-9.-]+|\[[0-9a-fA-F:.]+\])(?::([0-9]+))?)\/([-_a-zA-Z0-9]+)$/.exec(
      value,
    );
  if (!match) return false;
  const server = match[1];
  const host = match[2];
  const port = match[3];
  const mediaId = match[4];
  if (!server || !host || server.length > MAX_MXC_SERVER_NAME_LEN) return false;
  if (!mediaId || mediaId.length > MAX_MXC_MEDIA_ID_LEN) return false;
  if (port !== undefined && !isValidMxcPort(port)) return false;
  if (!host.startsWith("[")) return isValidDnsOrIpv4Host(host);
  try {
    return Boolean(new URL(`https://${server}`).hostname);
  } catch {
    return false;
  }
}
