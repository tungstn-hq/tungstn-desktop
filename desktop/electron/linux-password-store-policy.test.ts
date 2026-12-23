import { describe, expect, it } from "vitest";
import {
  assessLinuxSecureStorage,
  resolveLinuxPasswordStorePolicy,
} from "./linux-password-store-policy";

describe("Linux password-store policy", () => {
  it("uses Secret Service for compositor-only desktops", () => {
    expect(
      resolveLinuxPasswordStorePolicy({
        environment: {
          xdgCurrentDesktop: "Hyprland",
          xdgSessionDesktop: "Hyprland",
        },
      }),
    ).toEqual({
      rejectedRequestedStore: false,
      source: "secret-service",
      store: "gnome-libsecret",
    });
  });

  it("uses Secret Service for unknown and mixed desktop identities", () => {
    expect(
      resolveLinuxPasswordStorePolicy({
        environment: {
          desktopSession: "niri",
          xdgCurrentDesktop: "niri:GNOME",
        },
      }).store,
    ).toBe("gnome-libsecret");
  });

  it.each([
    ["4", "kwallet"],
    ["5", "kwallet5"],
    ["6", "kwallet6"],
  ] as const)("selects the matching KDE %s wallet", (version, store) => {
    expect(
      resolveLinuxPasswordStorePolicy({
        environment: {
          kdeFullSession: "true",
          kdeSessionVersion: version,
          xdgCurrentDesktop: "KDE",
        },
      }),
    ).toEqual({
      rejectedRequestedStore: false,
      source: "kde-session",
      store,
    });
  });

  it("leaves an unversioned KDE session to Electron's native detection", () => {
    expect(
      resolveLinuxPasswordStorePolicy({
        environment: {
          desktopSession: "plasmawayland",
        },
      }),
    ).toEqual({
      rejectedRequestedStore: false,
      source: "kde-autodetect",
      store: null,
    });
  });

  it("preserves an explicit supported backend", () => {
    expect(
      resolveLinuxPasswordStorePolicy({
        environment: {
          xdgCurrentDesktop: "Hyprland",
        },
        requestedStore: "kwallet6",
      }),
    ).toEqual({
      rejectedRequestedStore: false,
      source: "explicit",
      store: "kwallet6",
    });
  });

  it.each(["basic", "basic_text", "future-unknown-backend"])(
    "rejects insecure or unknown explicit backend %s",
    (requestedStore) => {
      expect(
        resolveLinuxPasswordStorePolicy({
          environment: {
            xdgCurrentDesktop: "Hyprland",
          },
          requestedStore,
        }),
      ).toEqual({
        rejectedRequestedStore: true,
        source: "secret-service",
        store: "gnome-libsecret",
      });
    },
  );
});

describe("Linux secure-storage assessment", () => {
  it.each(["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"])(
    "accepts available secure backend %s",
    (backend) => {
      expect(assessLinuxSecureStorage(backend, true)).toEqual({
        secure: true,
      });
    },
  );

  it("rejects Electron's plaintext fallback", () => {
    expect(assessLinuxSecureStorage("basic_text", true)).toEqual({
      reason: "plaintext",
      secure: false,
    });
  });

  it("rejects a secure backend whose key is unavailable", () => {
    expect(assessLinuxSecureStorage("gnome_libsecret", false)).toEqual({
      reason: "unavailable",
      secure: false,
    });
  });

  it("fails closed for unknown future backends", () => {
    expect(assessLinuxSecureStorage("future_backend", true)).toEqual({
      reason: "unsupported",
      secure: false,
    });
  });
});
