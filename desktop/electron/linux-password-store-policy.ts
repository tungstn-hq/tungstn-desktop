export const SECURE_LINUX_PASSWORD_STORES = [
  "gnome-libsecret",
  "kwallet",
  "kwallet5",
  "kwallet6",
] as const;

export type SecureLinuxPasswordStore =
  (typeof SECURE_LINUX_PASSWORD_STORES)[number];

const SECURE_LINUX_STORAGE_BACKENDS = new Set([
  "gnome_libsecret",
  "kwallet",
  "kwallet5",
  "kwallet6",
]);

export interface LinuxDesktopEnvironment {
  desktopSession?: string;
  kdeFullSession?: string;
  kdeSessionVersion?: string;
  xdgCurrentDesktop?: string;
  xdgSessionDesktop?: string;
}

export interface LinuxPasswordStorePolicy {
  rejectedRequestedStore: boolean;
  source: "explicit" | "kde-session" | "kde-autodetect" | "secret-service";
  store: SecureLinuxPasswordStore | null;
}

export type LinuxSecureStorageAssessment =
  | { secure: true }
  | {
      reason: "plaintext" | "unavailable" | "unsupported";
      secure: false;
    };

function normalizePasswordStore(value: string | undefined): string | null {
  const normalized = value?.trim().toLowerCase();
  return normalized ? normalized : null;
}

function isSecurePasswordStore(
  value: string,
): value is SecureLinuxPasswordStore {
  return (SECURE_LINUX_PASSWORD_STORES as readonly string[]).includes(value);
}

function desktopIdentity(environment: LinuxDesktopEnvironment): string {
  return [
    environment.xdgCurrentDesktop,
    environment.xdgSessionDesktop,
    environment.desktopSession,
  ]
    .filter(Boolean)
    .join(":")
    .toLowerCase();
}

function isKdeSession(environment: LinuxDesktopEnvironment): boolean {
  const identity = desktopIdentity(environment);
  const kdeVersion = environment.kdeSessionVersion?.trim();
  return (
    environment.kdeFullSession?.toLowerCase() === "true" ||
    kdeVersion === "4" ||
    kdeVersion === "5" ||
    kdeVersion === "6" ||
    /(^|[:;,\s/_-])(kde|plasma)(?:\d+|wayland|x11)?($|[:;,\s/_-])/.test(
      identity,
    )
  );
}

function resolveKdePasswordStore(
  environment: LinuxDesktopEnvironment,
): SecureLinuxPasswordStore | null {
  if (!isKdeSession(environment)) return null;

  const version = environment.kdeSessionVersion?.trim();
  if (version === "6") return "kwallet6";
  if (version === "5") return "kwallet5";
  if (version === "4") return "kwallet";

  const identity = desktopIdentity(environment);
  if (/(^|[:;,\s/_-])(kde|plasma)6($|[:;,\s/_-])/.test(identity)) {
    return "kwallet6";
  }
  if (/(^|[:;,\s/_-])(kde|plasma)5($|[:;,\s/_-])/.test(identity)) {
    return "kwallet5";
  }
  if (/(^|[:;,\s/_-])(kde|plasma)4($|[:;,\s/_-])/.test(identity)) {
    return "kwallet";
  }

  return null;
}

export function resolveLinuxPasswordStorePolicy(options: {
  environment: LinuxDesktopEnvironment;
  requestedStore?: string;
}): LinuxPasswordStorePolicy {
  const requestedStore = normalizePasswordStore(options.requestedStore);
  if (requestedStore && isSecurePasswordStore(requestedStore)) {
    return {
      rejectedRequestedStore: false,
      source: "explicit",
      store: requestedStore,
    };
  }

  const rejectedRequestedStore = requestedStore !== null;
  const kdeStore = resolveKdePasswordStore(options.environment);
  if (kdeStore) {
    return {
      rejectedRequestedStore,
      source: "kde-session",
      store: kdeStore,
    };
  }

  if (isKdeSession(options.environment)) {
    // An unversioned KDE session is safer left to Electron's native KWallet
    // detection than guessed. The post-ready assessment still rejects a
    // plaintext or unavailable result.
    return {
      rejectedRequestedStore,
      source: "kde-autodetect",
      store: null,
    };
  }

  // Despite its Chromium-facing name, gnome-libsecret speaks the desktop-
  // neutral Secret Service API and supports providers such as GNOME Keyring,
  // KeePassXC, and other org.freedesktop.secrets implementations.
  return {
    rejectedRequestedStore,
    source: "secret-service",
    store: "gnome-libsecret",
  };
}

export function assessLinuxSecureStorage(
  backend: string,
  encryptionAvailable: boolean,
): LinuxSecureStorageAssessment {
  if (backend === "basic_text") {
    return { reason: "plaintext", secure: false };
  }
  if (!SECURE_LINUX_STORAGE_BACKENDS.has(backend)) {
    // Unknown backends require an explicit review before Tungstn trusts their
    // security properties.
    return { reason: "unsupported", secure: false };
  }
  if (!encryptionAvailable) {
    return { reason: "unavailable", secure: false };
  }
  return { secure: true };
}
