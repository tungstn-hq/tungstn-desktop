import { describe, expect, it } from "vitest";
import {
  createParticipantUserIdMap,
  groupVoiceParticipantsByUser,
  resolveCanonicalMatrixUserId,
  resolveParticipantUserId,
  selectResolvedParticipantIdentities,
} from "./matrix-participant-identity";

describe("participant identity mapping", () => {
  it("maps legacy and anonymized LiveKit identities to one Matrix user", () => {
    const legacyIdentity = "@alice:example.org:DEVICE";
    const anonymizedIdentity =
      "zIZAOerm4KvvkI7pBmE9/6V4hxgIu9VAAvN696pyi+8";
    const mapping = createParticipantUserIdMap(
      [legacyIdentity, anonymizedIdentity, "unrelated"],
      [
        {
          user_id: "@alice:example.org",
          device_id: "DEVICE",
          member_id: "member-123",
          participant_identity_hints: [
            legacyIdentity,
            anonymizedIdentity,
            "@alice:example.org:member-123",
          ],
        },
      ],
    );

    expect(mapping).toEqual({
      [legacyIdentity]: "@alice:example.org",
      [anonymizedIdentity]: "@alice:example.org",
    });
    expect(resolveParticipantUserId(anonymizedIdentity, mapping)).toBe(
      "@alice:example.org",
    );
    expect(resolveParticipantUserId("unrelated", mapping)).toBe("unrelated");
  });

  it("keeps unresolved transport identities out of the Matrix participant roster", () => {
    const transientIdentity = "opaque-livekit-transport-identity";
    const mappedIdentity = "mapped-livekit-identity";

    expect(
      selectResolvedParticipantIdentities(
        [
          "@me:example.org:MY_DEVICE",
          transientIdentity,
          mappedIdentity,
          "@alice:example.org:ALICE_DEVICE",
        ],
        { [mappedIdentity]: "@bob:example.org" },
      ),
    ).toEqual([
      "@me:example.org:MY_DEVICE",
      mappedIdentity,
      "@alice:example.org:ALICE_DEVICE",
    ]);
  });

  it("groups hashed and legacy LiveKit identities for one Matrix user into one canonical participant", () => {
    const hashedHenk = "pLhnkEQDUGEKXByIEeWDaNDblwe3HuUDCWyhoe6O+K0";
    const legacyHenk = "@garboetlr:matrix.org:9A0MbHbplk";
    const localBimmy = "@bimmy:matrix.tungstn.io:HOAQGFLEBJ";

    expect(
      groupVoiceParticipantsByUser(
        [hashedHenk, localBimmy, legacyHenk],
        {
          [hashedHenk]: "@garboetlr:matrix.org",
          [legacyHenk]: "@garboetlr:matrix.org",
          [localBimmy]: "@bimmy:matrix.tungstn.io",
        },
        ["@garboetlr:matrix.org", "@bimmy:matrix.tungstn.io"],
      ),
    ).toEqual([
      {
        userId: "@garboetlr:matrix.org",
        identities: [hashedHenk, legacyHenk],
      },
      {
        userId: "@bimmy:matrix.tungstn.io",
        identities: [localBimmy],
      },
    ]);
  });

  it("normalizes device-qualified Matrix identities even before room members load", () => {
    expect(
      resolveCanonicalMatrixUserId("@alice:example.com:ALICE_DEVICE", {}),
    ).toBe("@alice:example.com");
    expect(
      resolveCanonicalMatrixUserId("@alice:example.com:8448:ALICE_DEVICE", {}),
    ).toBe("@alice:example.com:8448");
    expect(
      resolveCanonicalMatrixUserId("@alice:example.com:8448", {}),
    ).toBe("@alice:example.com:8448");
  });
});
