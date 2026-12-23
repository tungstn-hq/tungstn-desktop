import { afterEach, describe, expect, it, vi } from "vitest";
import { qrLoginDevelopmentServer } from "./qr-login-availability";

afterEach(() => { vi.unstubAllEnvs(); });

describe("QR qualification gate", () => {
  it("stays closed in production even with a configured rendezvous", () => {
    vi.stubEnv("DEV", false);
    vi.stubEnv("VITE_TUNGSTN_QR_RENDEZVOUS_URL", "https://relay.example.org");
    expect(qrLoginDevelopmentServer()).toBeNull();
  });

  it.each([undefined, "", "example.org", "http://example.org", "https://user:password@example.org", "https://example.org/#qr", "https://example.org/?code=secret"])("requires an explicit uncredentialed HTTPS relay (%s)", (url) => {
    vi.stubEnv("DEV", true);
    vi.stubEnv("VITE_TUNGSTN_QR_RENDEZVOUS_URL", url);
    expect(qrLoginDevelopmentServer()).toBeNull();
  });

  it("enables only a deliberately configured development preview", () => {
    vi.stubEnv("DEV", true);
    vi.stubEnv("VITE_TUNGSTN_QR_RENDEZVOUS_URL", "https://relay.example.org");
    expect(qrLoginDevelopmentServer()).toBe("https://relay.example.org/");
  });
});
