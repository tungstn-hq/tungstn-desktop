import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditCargoLockText,
  auditCssText,
  auditHtmlText,
  auditPnpmLockText,
  auditSourceText,
  runNetworkEgressAudit,
} from "./check-network-egress.mjs";

const tempDirs = [];

function createTempRepoFixture() {
  const repoRoot = mkdtempSync(path.join(os.tmpdir(), "tungstn-egress-test-"));
  tempDirs.push(repoRoot);
  const desktopRoot = path.join(repoRoot, "desktop");
  mkdirSync(path.join(desktopRoot, "src"), { recursive: true });
  mkdirSync(path.join(desktopRoot, "electron"), { recursive: true });
  mkdirSync(path.join(desktopRoot, "shared"), { recursive: true });
  mkdirSync(path.join(desktopRoot, "public"), { recursive: true });

  writeFileSync(
    path.join(desktopRoot, "index.html"),
    '<!doctype html><html><head><meta charset="utf-8"></head><body><script type="module" src="/src/main.ts"></script></body></html>\n',
  );
  writeFileSync(
    path.join(desktopRoot, "src", "app.ts"),
    "export const ok = true;\n",
  );
  writeFileSync(
    path.join(desktopRoot, "pnpm-lock.yaml"),
    [
      "lockfileVersion: '9.0'",
      "importers:",
      "  .:",
      "    dependencies:",
      "      react:",
      "        specifier: ^19.3.1",
      "        version: 19.3.1",
      "packages:",
      "  react@19.3.1:",
      "    resolution: {integrity: sha512-dummy}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(repoRoot, "Cargo.lock"),
    [
      "version = 4",
      "",
      "[[package]]",
      'name = "unicode-segmentation"',
      'version = "1.12.0"',
      "",
    ].join("\n"),
  );

  return { repoRoot, desktopRoot };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("check-network-egress", () => {
  it("passes cleanly on the real repository with zero stale allowlist entries", () => {
    const result = runNetworkEgressAudit();
    expect(result.failures).toEqual([]);
    expect(result.scannedSourceFiles).toBeGreaterThan(100);
    expect(result.scannedAssetFiles).toBeGreaterThan(0);
  }, 30_000);

  it("does not falsely flag type-only imports, method names, or compliant offline widgets", () => {
    const typeOnlyRes = auditSourceText(
      "electron/auth-helper.ts",
      [
        'import type { ServerResponse } from "node:http";',
        'import { type AddressInfo } from "net";',
        'import type { UpdateInfo } from "electron-updater";',
        'import type { Room } from "livekit-client";',
        "export type X = typeof fetch;",
        "export function handle(res: ServerResponse, info: AddressInfo, update: UpdateInfo, room: Room) {",
        "  const svc = { fetch: () => 1 };",
        "  return [res, info, update, room, svc.fetch()];",
        "}",
      ].join("\n"),
      { allowlist: [] },
    );
    expect(typeOnlyRes.failures).toEqual([]);

    const compliantWindow = auditSourceText(
      "electron/good-window.ts",
      [
        'import { BrowserWindow, WebContentsView } from "electron";',
        "const viewOptions = { webPreferences: { sandbox: true, spellcheck: false } };",
        "export function open() {",
        "  new BrowserWindow({ webPreferences: { contextIsolation: true, spellcheck: false } });",
        "  new WebContentsView(viewOptions);",
        "}",
      ].join("\n"),
      { allowlist: [] },
    );
    expect(compliantWindow.failures).toEqual([]);

    const compliantEmojiPicker = auditSourceText(
      "src/shared/good-emoji.tsx",
      [
        'import Picker from "@emoji-mart/react";',
        'import data from "@emoji-mart/data";',
        'export const A = () => <Picker data={data} set="native" locale="en" />;',
        'export const B = (i18n: object) => <Picker data={data} set="native" locale="fr" i18n={i18n} />;',
      ].join("\n"),
      { allowlist: [] },
    );
    expect(compliantEmojiPicker.failures).toEqual([]);
  });

  it("blocks unauthorized Web/global network API calls, aliases, and computed lookups", () => {
    const cases = [
      ['fetch("https://example.com")', "web-api:fetch"],
      ['globalThis.fetch("https://example.com")', "web-api:fetch"],
      ['window["fetch"]("https://example.com")', "web-api:fetch"],
      ['self["fe" + "tch"]("https://example.com")', "web-api:fetch"],
      ['const g = globalThis; g.fetch("https://example.com")', "web-api:fetch"],
      ['const { fetch: f } = globalThis; f("https://example.com")', "web-api:fetch"],
      ['export function bad({ fetch: f } = globalThis) { return f("https://example.com"); }', "web-api:fetch"],
      ['let f: unknown; ({ fetch: f } = window); void f;', "web-api:fetch"],
      ['Reflect.get(globalThis, "fetch")', "web-api:fetch"],
      ['new WebSocket("wss://example.com")', "web-api:WebSocket"],
      ["new XMLHttpRequest()", "web-api:XMLHttpRequest"],
      ['new EventSource("https://example.com/events")', "web-api:EventSource"],
      ["new RTCPeerConnection()", "web-api:RTCPeerConnection"],
      ['new WebTransport("https://example.com")', "web-api:WebTransport"],
      ['navigator.sendBeacon("https://example.com", "x")', "web-api:navigator.sendBeacon"],
      ['window.navigator["sendBeacon"]("https://example.com")', "web-api:navigator.sendBeacon"],
      ['const { navigator: { sendBeacon } } = window; sendBeacon("https://example.com");', "web-api:navigator.sendBeacon"],
      ['const { navigator: nav } = window; nav.sendBeacon("https://example.com");', "web-api:navigator.sendBeacon"],
    ];

    for (const [snippet, expectedRule] of cases) {
      const result = auditSourceText("src/features/bad.ts", snippet, { allowlist: [] });
      expect(result.failures.some((line) => line.includes(`[${expectedRule}]`)), snippet).toBe(true);
    }
  });

  it("blocks unauthorized Node networking imports via static, dynamic, require, and builtin loads", () => {
    const cases = [
      ['import https from "node:https"; void https;', "node-net:https"],
      ['const dns = require("dns"); void dns;', "node-net:dns"],
      ['import { createRequire as mkReq } from "node:module"; const req = mkReq(import.meta.url); req("node:http");', "node-net:http"],
      ['export async function f() { return import("node:net"); }', "node-net:net"],
      ['export async function f() { return import("node:dns/promises"); }', "node-net:dns/promises"],
      ['const tls = process.getBuiltinModule("node:tls"); void tls;', "node-net:tls"],
      ['export { createServer } from "http";', "node-net:http"],
      ['export * from "node:http";', "node-net:http"],
    ];

    for (const [snippet, expectedRule] of cases) {
      const result = auditSourceText("electron/bad-node.ts", snippet, { allowlist: [] });
      expect(result.failures.some((line) => line.includes(`[${expectedRule}]`)), snippet).toBe(true);
    }
  });

  it("blocks crashReporter unconditionally and enforces allowlists on Electron net, openExternal, and updaters", () => {
    const cases = [
      ['import { crashReporter } from "electron"; crashReporter.start({ submitURL: "" });', "electron:crashReporter"],
      ['import * as e from "electron"; const { crashReporter } = e; crashReporter.start({ submitURL: "" });', "electron:crashReporter"],
      ['const e = require("electron"); const { crashReporter } = e; void crashReporter;', "electron:crashReporter"],
      ['export async function x() { const e = await import("electron"); const { crashReporter } = e; void crashReporter; }', "electron:crashReporter"],
      ['export * from "electron";', "electron:crashReporter"],
      ['const { crashReporter } = require("electron"); void crashReporter;', "electron:crashReporter"],
      ['import("electron").then(({ crashReporter }) => crashReporter.start({ submitURL: "" }));', "electron:crashReporter"],
      ['import { net } from "electron"; void net.fetch("https://example.com");', "electron:net"],
      ['import * as e from "electron"; const { net } = e; void net.fetch("https://example.com");', "electron:net"],
      ['import * as e from "electron"; void e.net.request("https://example.com");', "electron:net"],
      ['import { shell } from "electron"; void shell.openExternal("https://example.com");', "electron:shell.openExternal"],
      ['import * as e from "electron"; const { shell } = e; void shell.openExternal("https://example.com");', "electron:shell.openExternal"],
      ['import * as e from "electron"; const { shell: { openExternal } } = e; void openExternal("https://example.com");', "electron:shell.openExternal"],
      ['import { autoUpdater } from "electron"; autoUpdater.checkForUpdates();', "electron:updater"],
      ['import * as e from "electron"; const { autoUpdater } = e; autoUpdater.checkForUpdates();', "electron:updater"],
      ['import { autoUpdater } from "electron-updater"; autoUpdater.checkForUpdates();', "electron:updater"],
      ['export * from "electron-updater";', "electron:updater"],
      ['export async function u() { return import("electron-updater"); }', "electron:updater"],
    ];

    for (const [snippet, expectedRule] of cases) {
      const result = auditSourceText("electron/unlisted.ts", snippet, { allowlist: [] });
      expect(result.failures.some((line) => line.includes(`[${expectedRule}]`)), snippet).toBe(true);
    }
  });

  it("blocks livekit-client Room construction, namespace destructuring, re-exports, and .connect() calls across src and shared", () => {
    const cases = [
      'import { Room } from "livekit-client"; export const r = new Room();',
      'import * as LiveKit from "livekit-client"; export const r = new LiveKit.Room();',
      'import * as lk from "livekit-client"; const { Room: R } = lk; export const r = new R();',
      'export * from "livekit-client";',
      'import type { Room } from "livekit-client"; export function f(room: Room) { return room.connect("wss://lk", "tok"); }',
    ];

    for (const filePath of ["src/features/voice/bad-lk.ts", "shared/bad-lk.ts"]) {
      for (const snippet of cases) {
        const result = auditSourceText(filePath, snippet, { allowlist: [] });
        expect(
          result.failures.some((line) => line.includes("[renderer:livekit-transport]")),
          `${filePath}: ${snippet}`,
        ).toBe(true);
      }
    }
  });

  it("enforces webPreferences.spellcheck: false on BrowserWindow and WebContentsView including aliases, spreads, and desktop/shared", () => {
    const cases = [
      'import { BrowserWindow } from "electron"; new BrowserWindow({ webPreferences: { sandbox: true } });',
      'import { BrowserWindow } from "electron"; new BrowserWindow({ webPreferences: { spellcheck: true } });',
      'import { BrowserWindow } from "electron"; new BrowserWindow({});',
      'import { BrowserWindow } from "electron"; export function f(extra: object) { new BrowserWindow({ webPreferences: { spellcheck: false }, ...extra }); }',
      'import { BrowserWindow } from "electron"; const BW = BrowserWindow; new BW({});',
      'import * as e from "electron"; const { BrowserWindow: BW } = e; new BW({});',
      'import { WebContentsView } from "electron"; const opts = { webPreferences: { sandbox: true } }; new WebContentsView(opts);',
    ];

    for (const filePath of ["electron/bad-win.ts", "shared/bad-win.ts"]) {
      for (const snippet of cases) {
        const result = auditSourceText(filePath, snippet, { allowlist: [] });
        expect(
          result.failures.some((line) => line.includes("[electron:spellcheck-disabled]")),
          `${filePath}: ${snippet}`,
        ).toBe(true);
      }
    }
  });

  it("enforces offline emoji-mart Picker and direct init/new Picker props across src and shared", () => {
    const cases = [
      'import Picker from "@emoji-mart/react"; import data from "@emoji-mart/data"; export const C = () => <Picker data={data} locale="en" />;',
      'import Picker from "@emoji-mart/react"; import data from "@emoji-mart/data"; export const C = () => <Picker data={data} set="apple" locale="en" />;',
      'import Picker from "@emoji-mart/react"; export const C = () => <Picker set="native" locale="en" />;',
      'import Picker from "@emoji-mart/react"; import data from "@emoji-mart/data"; export const C = () => <Picker data={data} set="native" />;',
      'import Picker from "@emoji-mart/react"; import data from "@emoji-mart/data"; export const C = () => <Picker data={data} set="native" locale="fr" />;',
      'import Picker from "@emoji-mart/react"; export const C = () => <Picker data={""} set="native" locale="en" />;',
      'import Picker from "@emoji-mart/react"; import data from "@emoji-mart/data"; export const C = () => <Picker data={data} set="native" locale="fr" i18n={""} />;',
      'import Picker from "@emoji-mart/react"; import data from "@emoji-mart/data"; export const C = (extra: object) => <Picker data={data} set="native" locale="en" {...extra} />;',
      'import * as EM from "@emoji-mart/react"; import data from "@emoji-mart/data"; export const C = () => <EM.default data={data} />;',
      'import { init } from "emoji-mart"; import data from "@emoji-mart/data"; void init({ data });',
      'import { Picker } from "emoji-mart"; import data from "@emoji-mart/data"; void new Picker({ data, set: "apple", locale: "en" });',
    ];

    for (const filePath of ["src/shared/bad-emoji.tsx", "shared/bad-emoji.tsx"]) {
      for (const snippet of cases) {
        const result = auditSourceText(filePath, snippet, { allowlist: [] });
        expect(
          result.failures.some((line) => line.includes("[renderer:emoji-mart-offline]")),
          `${filePath}: ${snippet}`,
        ).toBe(true);
      }
    }

    const validDirectInit = auditSourceText(
      "src/shared/good-direct-emoji.ts",
      'import { init, Picker } from "emoji-mart"; import data from "@emoji-mart/data"; void init({ data, set: "native", locale: "en" }); void new Picker({ data, set: "native", locale: "en" });',
      { allowlist: [] },
    );
    expect(validDirectInit.failures).toEqual([]);
  });

  it("blocks external URLs in shipped CSS and HTML including whitespace/SVG/meta-refresh edge cases while ignoring comments", () => {
    expect(
      auditCssText(
        "src/clean.css",
        '/* url("https://ignored.example/x.png") */\n@font-face { src: url("./local.woff2"); }\n',
      ),
    ).toEqual([]);

    expect(
      auditCssText("src/bad.css", 'body { background: url("https://cdn.example/bg.png"); }'),
    ).toHaveLength(1);
    expect(
      auditCssText("src/bad.css", '@import "https://fonts.googleapis.com/css2?family=Inter";'),
    ).toHaveLength(1);
    expect(
      auditCssText("src/bad.css", '@import"https://fonts.googleapis.com/css2?family=Inter";'),
    ).toHaveLength(1);
    expect(
      auditCssText("src/bad.css", "body { background: url(//cdn.example/bg.png); }"),
    ).toHaveLength(1);

    expect(
      auditHtmlText(
        "index.html",
        '<!-- <script src="https://ignored.example/a.js"></script> -->\n<script type="module" src="/src/main.ts"></script>',
      ),
    ).toEqual([]);

    expect(
      auditHtmlText("index.html", '<link rel="preconnect" href="https://fonts.gstatic.com" />'),
    ).not.toEqual([]);
    expect(
      auditHtmlText("index.html", '<script src="https://cdn.example/tracker.js"></script>'),
    ).not.toEqual([]);
    expect(
      auditHtmlText("index.html", '<img src="//cdn.example/pixel.gif" />'),
    ).not.toEqual([]);
    expect(
      auditHtmlText("index.html", '<svg><image xlink:href="https://cdn.example/x.svg" /></svg>'),
    ).not.toEqual([]);
    expect(
      auditHtmlText("index.html", '<meta http-equiv="refresh" content="0;url=https://evil.example/bounce" />'),
    ).not.toEqual([]);
    expect(
      auditHtmlText(
        "index.html",
        "<style>body { background: url(https://cdn.example/bg.png); }</style >",
      ),
    ).not.toEqual([]);
  });

  it("blocks telemetry/analytics/crash-reporting packages in pnpm-lock.yaml (including tarball metadata names) and Cargo.lock", () => {
    const cleanPnpm = [
      "lockfileVersion: '9.0'",
      "packages:",
      "  vitest@4.1.12:",
      "    peerDependencies:",
      "      '@opentelemetry/api': ^1.9.0",
      "",
    ].join("\n");
    expect(auditPnpmLockText(cleanPnpm)).toEqual([]);

    const badPnpm = [
      "lockfileVersion: '9.0'",
      "importers:",
      "  .:",
      "    dependencies:",
      "      analytics-alias:",
      "        specifier: npm:posthog-js@^1.0.0",
      "        version: npm:posthog-js@1.200.0",
      "packages:",
      "  '@sentry/electron@5.0.0':",
      "    resolution: {integrity: sha512-dummy}",
      "  'my-tarball@https://example.org/pkg.tgz':",
      "    name: mixpanel-browser",
      "    version: 2.50.0",
      "  update-electron-app@3.0.0:",
      "    resolution: {integrity: sha512-dummy}",
      "",
    ].join("\n");
    const npmFailures = auditPnpmLockText(badPnpm);
    expect(npmFailures.some((line) => line.includes("@sentry/electron"))).toBe(true);
    expect(npmFailures.some((line) => line.includes("posthog-js"))).toBe(true);
    expect(npmFailures.some((line) => line.includes("mixpanel-browser"))).toBe(true);
    expect(npmFailures.some((line) => line.includes("update-electron-app"))).toBe(true);

    const cleanCargo = [
      "version = 4",
      "[[package]]",
      'name = "unicode-segmentation"',
      'version = "1.12.0"',
      "",
    ].join("\n");
    expect(auditCargoLockText(cleanCargo)).toEqual([]);

    const badCargo = [
      "version = 4",
      "[[package]] # comment",
      'name = "sentry-tracing" # inline comment',
      'version = "0.35.0"',
      "[[package]]",
      'name = "opentelemetry_otlp"',
      'version = "0.26.0"',
      "",
    ].join("\n");
    const cargoFailures = auditCargoLockText(badCargo);
    expect(cargoFailures.some((line) => line.includes("sentry-tracing"))).toBe(true);
    expect(cargoFailures.some((line) => line.includes("opentelemetry_otlp"))).toBe(true);
  });

  it("fails on stale allowlist entries so unused exceptions cannot linger", () => {
    const { repoRoot, desktopRoot } = createTempRepoFixture();
    const result = runNetworkEgressAudit({
      desktopRoot,
      repoRoot,
      allowlist: [
        {
          file: "src/app.ts",
          rule: "web-api:fetch",
          reason: "Unused stale test entry",
        },
      ],
    });
    expect(result.failures).toEqual([
      "stale allowlist entry: src/app.ts [web-api:fetch] no longer matches any code (remove it from DEFAULT_EGRESS_ALLOWLIST)",
    ]);
  });
});
