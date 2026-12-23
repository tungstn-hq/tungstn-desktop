import { describe, expect, it } from "vitest";

const bannedRendererInvoke = ["electronAPI", "invoke"].join(".");
const sourceModules = import.meta.glob("/src/**/*.{ts,tsx}", {
  query: "?raw",
  import: "default",
  eager: true,
});

describe("renderer IPC boundary", () => {
  it("does not use the removed generic Electron command escape hatch", () => {
    const offenders = Object.entries(sourceModules)
      .filter(([, source]) => (
        typeof source === "string" && source.includes(bannedRendererInvoke)
      ))
      .map(([file]) => file.slice(1));

    expect(offenders).toEqual([]);
  });
});
