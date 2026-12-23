import { describe, expect, it } from "vitest";
import manifestEntries from "../../../shared/app-command-manifest.json";
import { commandIds } from "./ids";

interface ManifestEntry {
  id: string;
}

describe("app command manifest", () => {
  it("contains every frontend command id", () => {
    const entries = manifestEntries as ManifestEntry[];
    const manifestIds = entries.map((entry) => entry.id).sort();
    const frontendIds = Object.values(commandIds).sort();

    expect(manifestIds).toEqual(frontendIds);
  });
});
