import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine, Request, RequestType } from "@adguard/tsurlfilter";
import { classifyRules } from "./url-tracking-rules.mjs";
import { checkRules, prepareSnapshot, updateRules } from "./update-url-tracking-rules.mjs";

const source = await readFile(new URL("../vendor/url-tracking/adguard-url-tracking.txt", import.meta.url));
const license = await readFile(new URL("../vendor/url-tracking/LICENSE", import.meta.url));
const directories = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("reviewed URL tracking rule importer", () => {
  it("reproduces the committed data offline and retains every exception", async () => {
    const result = await checkRules();
    expect(result.report.exceptions).toBe(101);
    expect(result.report.widenedExceptions).toHaveLength(2);
    expect(result.report.selectedRules + result.report.excluded.length).toBe(result.report.sourceRules);
  });

  it("uses the parser for regex commas and widens unknown-context exceptions only", () => {
    const result = classifyRules([
      "$removeparam=/^test=[0-9]{2\\,4}$/",
      "||example.org^$removeparam=~keep",
      "||example.org^$removeparam",
      "@@||example.org^$removeparam",
      "||other.example^$removeparam=x,third-party",
      "@@||protected.example^$app=app.exe,removeparam=x",
      "@@||document.example^$document",
    ].join("\n"));
    expect(result.report.excluded).toHaveLength(3);
    expect(result.report.exceptions).toBe(3);
    expect(result.content).toContain("@@||protected.example^$removeparam=x");
    expect(result.content).toContain("{2\\,4}");
  });

  it.each(["!#if true\n$removeparam=x", "@@||example.org^$unreviewed,removeparam=x", "||example.org^$urltransform=/a/b/"])("rejects syntax needing review", (rules) => {
    expect(() => classifyRules(rules)).toThrow();
  });

  it("does not silently lose an upstream exception", () => {
    const next = source.toString().replace("@@||eneba.com^$removeparam=utm_source\r\n", "");
    expect(() => prepareSnapshot(Buffer.from(next), source.toString())).toThrow("removes 1 exceptions");
    expect(prepareSnapshot(Buffer.from(next), source.toString(), true).changes.removedExceptions).toEqual(["@@||eneba.com^$removeparam=utm_source"]);
  });

  it("keeps the prior snapshot intact after a failed download or validation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "url-tracking-updater-test-"));
    directories.push(directory);
    await writeFile(join(directory, "adguard-url-tracking.txt"), source);
    await writeFile(join(directory, "metadata.json"), "previous metadata");
    for (const fetchResource of [
      async () => { throw new Error("offline"); },
      async () => new Response("invalid source"),
      async (url) => new Response(url.endsWith("17.txt") ? source : "invalid license"),
    ]) {
      await expect(updateRules({ directory, fetchResource })).rejects.toThrow();
      expect(await readFile(join(directory, "adguard-url-tracking.txt"))).toEqual(source);
      expect(await readFile(join(directory, "metadata.json"), "utf8")).toBe("previous metadata");
    }
    await updateRules({ directory, fetchResource: async (url) => new Response(url.endsWith("17.txt") ? source : license) });
    await expect(checkRules(directory)).resolves.toBeDefined();
  });

  it("preserves badfilter's parameter identity and document-scoped behavior", () => {
    const result = classifyRules("$removeparam=a\n$removeparam=b\n$removeparam=a,badfilter,domain=example.org");
    const engine = Engine.createSync({ filters: [{ id: 17, content: result.content }] });
    for (const [host, expected] of [["example.org", "a=1"], ["other.org", ""]]) {
      const url = `https://${host}/?a=1&b=2`;
      const cleaned = engine.matchRequest(new Request(url, url, RequestType.Document)).getRemoveParamRules()
        .filter((rule) => !rule.isAllowlist())
        .reduce((value, rule) => rule.getAdvancedModifier().removeParameters(value), url);
      expect(cleaned).toBe(`https://${host}/${expected ? `?${expected}` : ""}`);
    }
  });
});
