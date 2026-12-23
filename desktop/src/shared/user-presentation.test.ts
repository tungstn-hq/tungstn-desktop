import { describe, expect, it } from "vitest";
import { colorFor, localPart } from "./user-presentation";

describe("shared user presentation helpers", () => {
  it("extracts a readable Matrix localpart", () => {
    expect(localPart("@alice:matrix.org")).toBe("alice");
    expect(localPart("bob:matrix.org")).toBe("bob");
    expect(localPart("plain-user")).toBe("plain-user");
  });

  it("returns a stable avatar fallback color", () => {
    expect(colorFor("@alice:matrix.org")).toBe(colorFor("@alice:matrix.org"));
    expect(colorFor("@alice:matrix.org")).toMatch(/^#[0-9a-f]{6}$/);
  });
});
