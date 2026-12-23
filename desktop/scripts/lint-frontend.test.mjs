import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("./lint-frontend.mjs", import.meta.url));
const fixtures = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    rmSync(fixture, { recursive: true, force: true });
  }
});

function lint(source, { strict = true, file = "src/example.ts" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tungstn-frontend-lint-"));
  fixtures.push(root);
  for (const directory of ["electron", "src", "scripts", dirname(file)]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  writeFileSync(join(root, "scripts/frontend-lint-baseline.json"), '{"oversizedFiles":{}}');
  writeFileSync(join(root, file), source);
  return spawnSync(process.execPath, [script, ...(strict ? ["--strict"] : [])], {
    cwd: root,
    encoding: "utf8",
  });
}

describe("frontend lint gates", () => {
  it("reports large cohesive modules without failing strict mode on line count alone", () => {
    const result = lint("// Cohesive platform adapter.\n".repeat(850));
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("850 lines; review module cohesion");
    expect(result.stderr).toContain("advisory");
  });

  it("still rejects private cross-feature imports in a large module", () => {
    const result = lint(
      'import { privateStore } from "@/features/voice/private-store";\n'
        + "// Context.\n".repeat(850),
      { file: "src/features/timeline/example.ts" },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cross-feature import must use voice's public entrypoint");
  });

  it("continues promoting platform access warnings in strict mode", () => {
    const source = "window.electronAPI.rendererReady();\n";
    expect(lint(source, { strict: false }).status).toBe(0);
    const result = lint(source);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("direct window.electronAPI access");
  });

  it.each([
    ["const state = ready ? (busy ? 'busy' : 'ready') : 'loading';", "replace nested ternary"],
    ["function Component() { if (ready) useEffect(() => {}); }", "React hook call must stay at the top level"],
    ["window.electronAPI.invoke('arbitrary-command');", "do not use generic electronAPI.invoke"],
  ])("keeps syntax and bridge checks blocking: %s", (source, diagnostic) => {
    const result = lint(source);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(diagnostic);
  });
});
