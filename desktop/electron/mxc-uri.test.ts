import { describe, expect, it } from "vitest";
import {
  isMxcUrl,
  MAX_MXC_MEDIA_ID_LEN,
  MAX_MXC_SERVER_NAME_LEN,
} from "./mxc-uri";

function dnsServerNameOfLen(length: number): string {
  return [
    "a".repeat(63),
    "b".repeat(63),
    "c".repeat(63),
    "d".repeat(length - 192),
  ].join(".");
}

describe("isMxcUrl", () => {
  it.each([
    "mxc://matrix.example.org/abc123",
    "mxc://test/image",
    "mxc://a-b.c-d.example/media_id-0123_XYZ",
    "mxc://matrix.example.org:8448/abc123",
    "mxc://matrix.example.org:0/abc123",
    "mxc://matrix.example.org:1/abc123",
    "mxc://matrix.example.org:65535/abc123",
    "mxc://127.0.0.1/media1",
    "mxc://127.0.0.1:8448/media1",
    "mxc://0.0.0.0/media1",
    "mxc://255.255.255.255/media1",
    "mxc://[2001:db8::1]/media_123",
    "mxc://[2001:db8::1]:8448/media_123",
    "mxc://[2001:db8::1]:0/media_123",
    "mxc://[::1]:65535/media_123",
    `mxc://${dnsServerNameOfLen(MAX_MXC_SERVER_NAME_LEN)}/id`,
    `mxc://example.org/${"m".repeat(MAX_MXC_MEDIA_ID_LEN)}`,
  ])("accepts valid MXC URI %s", (uri) => {
    expect(isMxcUrl(uri)).toBe(true);
  });

  it.each([
    null,
    undefined,
    "",
    "https://matrix.example.org/abc123",
    "http://matrix.example.org/abc123",
    "MXC://matrix.example.org/abc123",
    "mxc://matrix.example.org",
    "mxc://matrix.example.org/",
    "mxc:///abc123",
    "mxc://matrix.example.org/abc/def",
    "mxc://matrix.example.org/abc?query=1",
    "mxc://matrix.example.org/abc#frag",
    "mxc://user@matrix.example.org/abc123",
    "mxc://matrix.example.org:8448/abc 123",
    "mxc://matrix.example.org/abc.png",
    "mxc://matrix.example.org/abc%20def",
    "mxc://matrix.example.org/é",
    // Dot-segment path traversal & invalid DNS labels / IPv4 addresses.
    "mxc://../config",
    "mxc://./id",
    "mxc://example..org/id",
    "mxc://.example.org/id",
    "mxc://example.org./id",
    "mxc://-bad/id",
    "mxc://bad-/id",
    "mxc://foo.-bar.org/id",
    "mxc://foo.bar-.org/id",
    "mxc://-/id",
    "mxc://999.999.999.999/id",
    "mxc://127.0.0.01/id",
    "mxc://127.0.1/id",
    `mxc://${"a".repeat(64)}.org/id`,
    // Port edge cases: reject leading zeros, empty ports, and out-of-range values.
    "mxc://matrix.example.org:/abc123",
    "mxc://matrix.example.org:00/abc123",
    "mxc://matrix.example.org:08448/abc123",
    "mxc://matrix.example.org:0000008448/abc123",
    "mxc://matrix.example.org:65536/abc123",
    "mxc://matrix.example.org:99999/abc123",
    "mxc://matrix.example.org:100000/abc123",
    "mxc://[2001:db8::1]:08448/abc123",
    "mxc://[2001:db8::1]:65536/abc123",
    // Malformed IPv6 literals.
    "mxc://[]/abc123",
    "mxc://[invalid]/abc123",
    "mxc://[:::1]/abc123",
    "mxc://[2001:db8::1:2:3:4:5:6:7]/abc123",
    // Length limits matching Rust validated_mxc & Matrix media_id bounds.
    `mxc://${dnsServerNameOfLen(MAX_MXC_SERVER_NAME_LEN + 1)}/id`,
    `mxc://${dnsServerNameOfLen(MAX_MXC_SERVER_NAME_LEN - 4)}:8448/id`,
    `mxc://example.org/${"m".repeat(MAX_MXC_MEDIA_ID_LEN + 1)}`,
  ])("rejects invalid MXC URI %s", (uri) => {
    expect(isMxcUrl(uri)).toBe(false);
  });
});
