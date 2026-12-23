#!/usr/bin/env node
// Layer 1A static network-egress, offline-asset, and telemetry-dependency audit.
//
// Enforces fail-closed guardrails across desktop/src, desktop/electron, desktop/shared,
// shipped HTML/CSS assets, desktop/pnpm-lock.yaml, and repo-root Cargo.lock.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { load as loadYaml } from "js-yaml";
import ts from "typescript";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DESKTOP_ROOT = resolve(SCRIPT_DIR, "..");
const DEFAULT_REPO_ROOT = resolve(DEFAULT_DESKTOP_ROOT, "..");

const SOURCE_SCAN_DIRS = ["src", "electron", "shared"];
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".mts", ".cts"]);
const IGNORED_DIRS = new Set(["node_modules", "dist", "electron-dist"]);

const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self"]);
const GLOBAL_NET_APIS = new Set([
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "EventSource",
  "RTCPeerConnection",
  "WebTransport",
]);
const NODE_NET_MODULES = new Set([
  "http",
  "https",
  "http2",
  "net",
  "tls",
  "dgram",
  "dns",
  "dns/promises",
]);
const NODE_MODULE_SPECIFIERS = new Set(["module", "node:module"]);

export const DEFAULT_EGRESS_ALLOWLIST = [
  // Web / global network APIs
  {
    file: "src/shared/audio-playback-service.ts",
    rule: "web-api:fetch",
    reason: "Decodes local and custom-protocol audio buffers; external URLs are blocked by CSP and session onBeforeRequest",
  },
  {
    file: "electron/desktop-update-provider.ts",
    rule: "web-api:fetch",
    reason: "Fetches GitHub Releases metadata and Ed25519-signed update manifests",
  },
  // Electron net API
  {
    file: "electron/app-protocol.ts",
    rule: "electron:net",
    reason: "Streams bundled file:// renderer assets under the tungstn-app:// protocol",
  },
  // Electron shell.openExternal
  {
    file: "electron/platform-ipc.ts",
    rule: "electron:shell.openExternal",
    reason: "Opens protocol-allowlisted external URLs from trusted IPC requests",
  },
  {
    file: "electron/oauth.ts",
    rule: "electron:shell.openExternal",
    reason: "Launches user-initiated OAuth sign-in in the system browser",
  },
  {
    file: "electron/sso.ts",
    rule: "electron:shell.openExternal",
    reason: "Launches user-initiated SSO sign-in in the system browser",
  },
  {
    file: "electron/desktop-updates.ts",
    rule: "electron:shell.openExternal",
    reason: "Opens release page links for manual updates",
  },
  {
    file: "electron/window-navigation.ts",
    rule: "electron:shell.openExternal",
    reason: "Hands off blocked trusted main-frame external link clicks to the OS browser",
  },
  // Electron updater APIs
  {
    file: "electron/desktop-updates.ts",
    rule: "electron:updater",
    reason: "Coordinates intentional desktop updates and Squirrel.Mac staging",
  },
  {
    file: "electron/desktop-update-provider.ts",
    rule: "electron:updater",
    reason: "Implements the Ed25519-verified GitHub Releases provider for electron-updater",
  },
  {
    file: "electron/macos-app-install.ts",
    rule: "electron:updater",
    reason: "Extends electron-updater AppUpdater for macOS Ed25519 bundle updates",
  },
  // Node networking modules (127.0.0.1 loopback servers only)
  {
    file: "electron/encoded-video-bridge.ts",
    rule: "node-net:net",
    reason: "Loopback 127.0.0.1 TCP server for authenticated sidecar encoded-video frames",
  },
  {
    file: "electron/oauth.ts",
    rule: "node-net:http",
    reason: "Ephemeral 127.0.0.1 HTTP loopback listener for OAuth browser callbacks",
  },
  {
    file: "electron/sso.ts",
    rule: "node-net:http",
    reason: "Ephemeral 127.0.0.1 HTTP loopback listener for SSO browser callbacks",
  },
];

export const DENIED_NPM_TELEMETRY_EXACT = new Set([
  "airbrake-js",
  "amplitude-js",
  "analytics",
  "analytics-node",
  "applicationinsights",
  "aptabase",
  "bugsnag",
  "bugsnag-js",
  "countly-sdk-nodejs",
  "countly-sdk-web",
  "dd-trace",
  "electron-analytics",
  "electron-google-analytics",
  "electron-google-analytics4",
  "electron-nucleus",
  "electron-telemetry",
  "fathom-client",
  "ga-4-react",
  "heap-api",
  "highlight.run",
  "launchdarkly-js-client-sdk",
  "logrocket",
  "logrocket-react",
  "matomo-tracker",
  "mixpanel",
  "mixpanel-browser",
  "mixpanel-react-native",
  "newrelic",
  "nucleus-nodejs",
  "plausible-tracker",
  "posthog-js",
  "posthog-node",
  "posthog-react-native",
  "raven",
  "raven-js",
  "raygun",
  "raygun4js",
  "react-ga",
  "react-ga4",
  "react-hotjar",
  "react-microsoft-clarity",
  "react-piwik",
  "rollbar",
  "rudder-sdk-js",
  "sentry",
  "statsig-js",
  "trackjs",
  "umami",
  "universal-analytics",
  "update-electron-app",
  "@microsoft/clarity",
  "@nucleus/electron",
]);

export const DENIED_NPM_TELEMETRY_PREFIXES = [
  "@airbrake/",
  "@amplitude/",
  "@aptabase/",
  "@bugsnag/",
  "@datadog/",
  "@datapunt/matomo-tracker-",
  "@fullstory/",
  "@google-analytics/",
  "@gtag/",
  "@highlight-run/",
  "@honeybadger-io/",
  "@hotjar/",
  "@jonkoops/matomo-tracker-",
  "@launchdarkly/",
  "@microsoft/applicationinsights-",
  "@newrelic/",
  "@openreplay/",
  "@opentelemetry/auto-instrumentations-",
  "@opentelemetry/exporter-",
  "@opentelemetry/otlp-",
  "@opentelemetry/sdk-",
  "@plausible-analytics/",
  "@posthog/",
  "@rudderstack/",
  "@segment/",
  "@sentry/",
  "@sentry-internal/",
  "@snowplow/",
  "@statsig/",
  "@telemetrydeck/",
];

// Keep synchronized with crates/xtask/src/egress_audit.rs.
export const DENIED_CARGO_TELEMETRY_EXACT = new Set([
  "airbrake",
  "amplitude",
  "amplitude-rs",
  "appinsights",
  "aptabase",
  "bugsnag",
  "countly",
  "crash-handler-sentry",
  "datadog-apm",
  "datadog-tracing",
  "dd-trace",
  "ga4-mp",
  "google-analytics",
  "honeybadger",
  "launchdarkly-sdk",
  "launchdarkly-server-sdk",
  "logrocket",
  "matomo",
  "measurement-protocol",
  "mixpanel",
  "mixpanel-rs",
  "newrelic",
  "opentelemetry-datadog",
  "opentelemetry-http",
  "opentelemetry-jaeger",
  "opentelemetry-otlp",
  "opentelemetry-prometheus",
  "opentelemetry-proto",
  "opentelemetry-sdk",
  "opentelemetry-stdout",
  "opentelemetry-zipkin",
  "plausible",
  "posthog",
  "posthog-core",
  "posthog-rs",
  "raygun",
  "rollbar",
  "rudderanalytics",
  "segment",
  "segment-analytics",
  "sentry",
  "snowplow",
  "statsig",
  "tauri-plugin-aptabase",
  "telemetrydeck",
  "tracing-opentelemetry",
]);

export const DENIED_CARGO_TELEMETRY_PREFIXES = [
  "sentry-",
];

function extension(file) {
  const index = file.lastIndexOf(".");
  return index === -1 ? "" : file.slice(index).toLowerCase();
}

function isExcludedSourceFile(rel) {
  return /\.test\.[cm]?[tj]sx?$/i.test(rel) || /\.d\.[cm]?ts$/i.test(rel);
}

function collectFiles(dir, predicate) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      results.push(...collectFiles(join(dir, entry.name), predicate));
    } else if (entry.isFile()) {
      const fullPath = join(dir, entry.name);
      if (predicate(fullPath, entry.name)) {
        results.push(fullPath);
      }
    }
  }
  return results.sort();
}

function scriptKindForPath(rel) {
  const ext = extension(rel);
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".jsx") return ts.ScriptKind.JSX;
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function lineAndColumn(sourceFile, node) {
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(
    node.getStart(sourceFile),
  );
  return `${line + 1}:${character + 1}`;
}

function unwrapExpression(node) {
  let current = node;
  while (current) {
    if (
      ts.isParenthesizedExpression(current)
      || ts.isAsExpression(current)
      || ts.isSatisfiesExpression(current)
      || ts.isTypeAssertionExpression(current)
      || ts.isNonNullExpression(current)
    ) {
      current = current.expression;
      continue;
    }
    break;
  }
  return current;
}

function staticStringValue(node) {
  if (!node) return null;
  const expr = unwrapExpression(node);
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text;
  }
  if (
    ts.isBinaryExpression(expr)
    && expr.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    const left = staticStringValue(expr.left);
    const right = staticStringValue(expr.right);
    if (left !== null && right !== null) return left + right;
    return null;
  }
  if (ts.isTemplateExpression(expr)) {
    let result = expr.head.text;
    for (const span of expr.templateSpans) {
      const part = staticStringValue(span.expression);
      if (part === null) return null;
      result += part + span.literal.text;
    }
    return result;
  }
  return null;
}

function propertyNameText(nameNode) {
  if (!nameNode) return null;
  if (ts.isIdentifier(nameNode)) return nameNode.text;
  if (ts.isStringLiteral(nameNode) || ts.isNoSubstitutionTemplateLiteral(nameNode)) {
    return nameNode.text;
  }
  if (ts.isComputedPropertyName(nameNode)) {
    return staticStringValue(nameNode.expression);
  }
  return null;
}

function accessedPropertyName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) {
    return staticStringValue(node.argumentExpression);
  }
  return null;
}

function normalizeNodeNetModule(specifier) {
  if (typeof specifier !== "string") return null;
  const normalized = specifier.startsWith("node:")
    ? specifier.slice(5)
    : specifier;
  return NODE_NET_MODULES.has(normalized) ? normalized : null;
}

function isElectronUpdaterSpecifier(specifier) {
  return specifier === "electron-updater" || specifier.startsWith("electron-updater/");
}

function isTypeOnlyNode(node) {
  if (
    ts.isTypeNode(node)
    || ts.isInterfaceDeclaration(node)
    || ts.isTypeAliasDeclaration(node)
    || ts.isImportTypeNode(node)
    || ts.isTypeParameterDeclaration(node)
    || ts.isTypePredicateNode(node)
    || ts.isTypeQueryNode(node)
  ) {
    return true;
  }
  if (
    ts.isHeritageClause(node)
    && (
      node.token === ts.SyntaxKind.ImplementsKeyword
      || ts.isInterfaceDeclaration(node.parent)
    )
  ) {
    return true;
  }
  if (
    ts.canHaveModifiers(node)
    && ts.getModifiers(node)?.some((mod) => mod.kind === ts.SyntaxKind.DeclareKeyword)
  ) {
    return true;
  }
  return false;
}

function isValueIdentifierReference(node) {
  const parent = node.parent;
  if (!parent) return false;

  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
  if (
    (
      ts.isMethodDeclaration(parent)
      || ts.isPropertyDeclaration(parent)
      || ts.isGetAccessorDeclaration(parent)
      || ts.isSetAccessorDeclaration(parent)
      || ts.isParameter(parent)
      || ts.isVariableDeclaration(parent)
      || ts.isFunctionDeclaration(parent)
      || ts.isFunctionExpression(parent)
      || ts.isClassDeclaration(parent)
      || ts.isClassExpression(parent)
      || ts.isEnumDeclaration(parent)
      || ts.isEnumMember(parent)
      || ts.isLabeledStatement(parent)
      || ts.isJsxAttribute(parent)
    )
    && parent.name === node
  ) {
    return false;
  }
  if (ts.isLabeledStatement(parent) && parent.label === node) return false;
  if (
    (ts.isBreakStatement(parent) || ts.isContinueStatement(parent))
    && parent.label === node
  ) {
    return false;
  }
  if (
    ts.isBindingElement(parent)
    && (parent.name === node || parent.propertyName === node)
  ) {
    return false;
  }
  if (
    ts.isImportClause(parent)
    || ts.isImportSpecifier(parent)
    || ts.isNamespaceImport(parent)
  ) {
    return false;
  }
  if (ts.isExportSpecifier(parent)) {
    const exportDecl = parent.parent?.parent;
    if (exportDecl && ts.isExportDeclaration(exportDecl) && exportDecl.moduleSpecifier) {
      return false;
    }
    if (parent.propertyName && parent.name === node) return false;
  }
  if (
    (
      ts.isJsxOpeningElement(parent)
      || ts.isJsxSelfClosingElement(parent)
      || ts.isJsxClosingElement(parent)
    )
    && parent.tagName === node
  ) {
    return false;
  }
  if (ts.isMetaProperty(parent)) return false;

  return true;
}

function isDynamicImportCall(node) {
  return ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
}

function isRequireLikeCall(node, requireAliases) {
  if (!ts.isCallExpression(node)) return false;
  const callee = unwrapExpression(node.expression);
  if (ts.isIdentifier(callee)) {
    return callee.text === "require" || requireAliases.has(callee.text);
  }
  if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
    const prop = accessedPropertyName(callee);
    if (prop === "require") return true;
    if (prop === "getBuiltinModule") {
      const target = unwrapExpression(callee.expression);
      if (ts.isIdentifier(target) && target.text === "process") return true;
      if (
        (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target))
        && accessedPropertyName(target) === "process"
      ) {
        return true;
      }
    }
  }
  return false;
}

function isImportOrExportRuntime(node) {
  if (ts.isImportDeclaration(node)) {
    if (!node.importClause) return true;
    if (node.importClause.isTypeOnly) return false;
    if (node.importClause.name) return true;
    const bindings = node.importClause.namedBindings;
    if (!bindings) return true;
    if (ts.isNamespaceImport(bindings)) return true;
    return bindings.elements.some((el) => !el.isTypeOnly);
  }
  if (ts.isExportDeclaration(node)) {
    if (node.isTypeOnly) return false;
    if (!node.exportClause) return true;
    if (ts.isNamespaceExport(node.exportClause)) return true;
    return node.exportClause.elements.some((el) => !el.isTypeOnly);
  }
  return false;
}

function unwrapModuleLoadExpression(node) {
  const expr = unwrapExpression(node);
  if (ts.isAwaitExpression(expr)) {
    return unwrapExpression(expr.expression);
  }
  return expr;
}

function getLoadedModuleSpecifier(node, requireAliases) {
  const expr = unwrapModuleLoadExpression(node);
  if (isDynamicImportCall(expr) || isRequireLikeCall(expr, requireAliases)) {
    return staticStringValue(expr.arguments[0]);
  }
  return null;
}

function findNearestVariableInitializer(name, referenceNode) {
  const refPos = referenceNode.getStart();
  let current = referenceNode.parent;
  while (current) {
    if (
      ts.isBlock(current)
      || ts.isSourceFile(current)
      || ts.isModuleBlock(current)
      || ts.isCaseClause(current)
      || ts.isDefaultClause(current)
    ) {
      const statements = current.statements;
      let match = null;
      for (const stmt of statements) {
        if (stmt.getStart() > refPos) break;
        if (!ts.isVariableStatement(stmt)) continue;
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === name && decl.initializer) {
            match = decl.initializer;
          }
        }
      }
      if (match) return match;
    }
    current = current.parent;
  }
  return null;
}

function resolveObjectLiteral(expr, referenceNode, depth = 0) {
  if (!expr || depth > 4) return null;
  const unwrapped = unwrapExpression(expr);
  if (ts.isObjectLiteralExpression(unwrapped)) return unwrapped;
  if (ts.isIdentifier(unwrapped)) {
    const init = findNearestVariableInitializer(unwrapped.text, referenceNode);
    if (init) return resolveObjectLiteral(init, init, depth + 1);
  }
  return null;
}

function evaluateSpellcheckProperty(objLiteral, referenceNode, depth = 0) {
  if (!objLiteral || depth > 4) return "missing";
  let state = "missing";
  for (const prop of objLiteral.properties) {
    if (ts.isSpreadAssignment(prop)) {
      const spreadObj = resolveObjectLiteral(prop.expression, referenceNode, depth + 1);
      if (spreadObj) {
        const nested = evaluateSpellcheckProperty(spreadObj, spreadObj, depth + 1);
        if (nested !== "missing") state = nested;
      } else if (state === "false") {
        // Unknown spread after spellcheck: false could override it; fail closed.
        state = "invalid";
      }
      continue;
    }
    if (ts.isPropertyAssignment(prop)) {
      const key = propertyNameText(prop.name);
      if (key === "spellcheck") {
        const value = unwrapExpression(prop.initializer);
        state = value.kind === ts.SyntaxKind.FalseKeyword ? "false" : "invalid";
      }
    } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "spellcheck") {
      const init = findNearestVariableInitializer("spellcheck", referenceNode);
      const value = init ? unwrapExpression(init) : null;
      state = value?.kind === ts.SyntaxKind.FalseKeyword ? "false" : "invalid";
    }
  }
  return state;
}

function findWebPreferencesExpression(optionsObj, referenceNode, depth = 0) {
  if (!optionsObj || depth > 4) return null;
  let found = null;
  for (const prop of optionsObj.properties) {
    if (ts.isSpreadAssignment(prop)) {
      const spreadObj = resolveObjectLiteral(prop.expression, referenceNode, depth + 1);
      if (spreadObj) {
        const nested = findWebPreferencesExpression(spreadObj, spreadObj, depth + 1);
        if (nested) found = nested;
      } else if (found !== null) {
        // Unknown spread after webPreferences could overwrite webPreferences at runtime; fail closed.
        found = null;
      }
      continue;
    }
    if (ts.isPropertyAssignment(prop) && propertyNameText(prop.name) === "webPreferences") {
      found = prop.initializer;
    } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "webPreferences") {
      found = prop.name;
    }
  }
  return found;
}

function hasExplicitSpellcheckFalse(newExpr) {
  const firstArg = newExpr.arguments?.[0];
  if (!firstArg) return false;
  const optionsObj = resolveObjectLiteral(firstArg, newExpr);
  if (!optionsObj) return false;
  const webPrefsExpr = findWebPreferencesExpression(optionsObj, newExpr);
  if (!webPrefsExpr) return false;
  const webPrefsObj = resolveObjectLiteral(webPrefsExpr, webPrefsExpr);
  if (!webPrefsObj) return false;
  return evaluateSpellcheckProperty(webPrefsObj, webPrefsObj) === "false";
}

function isNonEmptyPropExpression(expr) {
  if (!expr) return false;
  const unwrapped = unwrapExpression(expr);
  if (
    unwrapped.kind === ts.SyntaxKind.NullKeyword
    || unwrapped.kind === ts.SyntaxKind.FalseKeyword
    || unwrapped.kind === ts.SyntaxKind.UndefinedKeyword
    || ts.isVoidExpression(unwrapped)
  ) {
    return false;
  }
  if (ts.isIdentifier(unwrapped) && (unwrapped.text === "undefined" || unwrapped.text === "NaN")) {
    return false;
  }
  if (ts.isNumericLiteral(unwrapped)) {
    return Number(unwrapped.text) !== 0;
  }
  if (ts.isBigIntLiteral(unwrapped)) {
    return unwrapped.text !== "0n" && unwrapped.text !== "0N";
  }
  if (ts.isPrefixUnaryExpression(unwrapped)) {
    if (
      unwrapped.operator === ts.SyntaxKind.ExclamationToken
      && unwrapExpression(unwrapped.operand).kind === ts.SyntaxKind.TrueKeyword
    ) {
      return false;
    }
    if (
      (unwrapped.operator === ts.SyntaxKind.MinusToken || unwrapped.operator === ts.SyntaxKind.PlusToken)
      && ts.isNumericLiteral(unwrapExpression(unwrapped.operand))
      && Number(unwrapExpression(unwrapped.operand).text) === 0
    ) {
      return false;
    }
  }
  const strVal = staticStringValue(unwrapped);
  if (strVal !== null) {
    return strVal.trim().length > 0;
  }
  return true;
}

function readJsxAttributeValue(attr) {
  if (!attr.initializer) return { present: true, staticString: null, nonEmpty: true };
  if (ts.isStringLiteral(attr.initializer)) {
    return {
      present: true,
      staticString: attr.initializer.text,
      nonEmpty: attr.initializer.text.trim().length > 0,
    };
  }
  if (ts.isJsxExpression(attr.initializer)) {
    const expr = attr.initializer.expression;
    return {
      present: true,
      staticString: staticStringValue(expr),
      nonEmpty: isNonEmptyPropExpression(expr),
    };
  }
  return { present: true, staticString: null, nonEmpty: false };
}

function collectObjectLiteralProps(objLiteral, referenceNode, depth = 0) {
  const propsMap = new Map();
  let hasUnsafeSpread = false;
  if (!objLiteral || depth > 4) {
    return { propsMap, hasUnsafeSpread: true };
  }

  for (const prop of objLiteral.properties) {
    if (ts.isSpreadAssignment(prop)) {
      const spreadObj = resolveObjectLiteral(prop.expression, referenceNode, depth + 1);
      if (spreadObj) {
        const nested = collectObjectLiteralProps(spreadObj, spreadObj, depth + 1);
        for (const [key, val] of nested.propsMap.entries()) {
          propsMap.set(key, val);
        }
        if (nested.hasUnsafeSpread) hasUnsafeSpread = true;
      } else {
        hasUnsafeSpread = true;
      }
      continue;
    }
    if (ts.isPropertyAssignment(prop)) {
      const key = propertyNameText(prop.name);
      if (key) {
        propsMap.set(key, {
          present: true,
          staticString: staticStringValue(prop.initializer),
          nonEmpty: isNonEmptyPropExpression(prop.initializer),
        });
      }
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      const init = findNearestVariableInitializer(prop.name.text, referenceNode);
      propsMap.set(prop.name.text, {
        present: true,
        staticString: init ? staticStringValue(init) : null,
        nonEmpty: init ? isNonEmptyPropExpression(init) : true,
      });
    }
  }

  return { propsMap, hasUnsafeSpread };
}

function validateEmojiMartProps(propsMap, hasUnsafeSpread = false) {
  const issues = [];
  if (hasUnsafeSpread) {
    issues.push("no unresolved spread props");
  }
  const dataProp = propsMap.get("data");
  if (!dataProp || !dataProp.nonEmpty) {
    issues.push("data");
  }
  const setProp = propsMap.get("set");
  if (!setProp || setProp.staticString !== "native") {
    issues.push('set="native"');
  }
  const i18nProp = propsMap.get("i18n");
  const localeProp = propsMap.get("locale");
  const hasOfflineLocale = Boolean(
    (i18nProp && i18nProp.nonEmpty)
    || (localeProp && localeProp.staticString === "en"),
  );
  if (!hasOfflineLocale) {
    issues.push('locale="en" (or explicit bundled i18n)');
  }
  return issues;
}

export function auditSourceText(rel, text, options = {}) {
  const normalizedRel = rel.replaceAll("\\", "/");
  const allowlist = options.allowlist ?? DEFAULT_EGRESS_ALLOWLIST;
  const allowlistKeys = new Set(
    allowlist.map((entry) => `${entry.file.replaceAll("\\", "/")}::${entry.rule}`),
  );
  const matchedAllowlistKeys = new Set();
  const failures = [];

  const sourceFile = ts.createSourceFile(
    normalizedRel,
    text,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForPath(normalizedRel),
  );

  function report(node, rule, message) {
    const key = `${normalizedRel}::${rule}`;
    if (allowlistKeys.has(key)) {
      matchedAllowlistKeys.add(key);
      return;
    }
    failures.push(`${normalizedRel}:${lineAndColumn(sourceFile, node)}: [${rule}] ${message}`);
  }

  const state = {
    moduleNamespaces: new Set(),
    createRequireAliases: new Set(),
    requireAliases: new Set(),
    globalAliases: new Set(),
    navigatorAliases: new Set(),
    electronNamespaces: new Set(),
    electronShellAliases: new Set(),
    electronWindowCtors: new Set(),
    liveKitNamespaces: new Set(),
    liveKitRoomCtors: new Set(),
    emojiMartReactNamespaces: new Set(),
    emojiMartPickerTags: new Set(),
    emojiMartDirectNamespaces: new Set(),
    emojiMartInitFns: new Set(),
    emojiMartDirectPickerCtors: new Set(),
    importsLiveKitClient: false,
  };

  function totalBindingsCount() {
    return (
      state.moduleNamespaces.size
      + state.createRequireAliases.size
      + state.requireAliases.size
      + state.globalAliases.size
      + state.navigatorAliases.size
      + state.electronNamespaces.size
      + state.electronShellAliases.size
      + state.electronWindowCtors.size
      + state.liveKitNamespaces.size
      + state.liveKitRoomCtors.size
      + state.emojiMartReactNamespaces.size
      + state.emojiMartPickerTags.size
      + state.emojiMartDirectNamespaces.size
      + state.emojiMartInitFns.size
      + state.emojiMartDirectPickerCtors.size
      + (state.importsLiveKitClient ? 1 : 0)
    );
  }

  function isGlobalObjectExpr(node) {
    const expr = unwrapExpression(node);
    if (!expr) return false;
    if (ts.isIdentifier(expr)) {
      return GLOBAL_OBJECTS.has(expr.text) || state.globalAliases.has(expr.text);
    }
    if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      const prop = accessedPropertyName(expr);
      return prop !== null && GLOBAL_OBJECTS.has(prop) && isGlobalObjectExpr(expr.expression);
    }
    return false;
  }

  function isNavigatorExpr(node) {
    const expr = unwrapExpression(node);
    if (!expr) return false;
    if (ts.isIdentifier(expr)) {
      return expr.text === "navigator" || state.navigatorAliases.has(expr.text);
    }
    if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      return accessedPropertyName(expr) === "navigator" && isGlobalObjectExpr(expr.expression);
    }
    return false;
  }

  function isNodeModuleExpr(node) {
    const expr = unwrapModuleLoadExpression(node);
    if (!expr) return false;
    if (ts.isIdentifier(expr) && state.moduleNamespaces.has(expr.text)) return true;
    const loaded = getLoadedModuleSpecifier(expr, state.requireAliases);
    return loaded !== null && NODE_MODULE_SPECIFIERS.has(loaded);
  }

  function isCreateRequireCallee(node) {
    const expr = unwrapExpression(node);
    if (!expr) return false;
    if (ts.isIdentifier(expr)) {
      return expr.text === "createRequire" || state.createRequireAliases.has(expr.text);
    }
    if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      return accessedPropertyName(expr) === "createRequire" && isNodeModuleExpr(expr.expression);
    }
    return false;
  }

  function isElectronModuleExpr(node) {
    const expr = unwrapModuleLoadExpression(node);
    if (!expr) return false;
    if (ts.isIdentifier(expr) && state.electronNamespaces.has(expr.text)) return true;
    return getLoadedModuleSpecifier(expr, state.requireAliases) === "electron";
  }

  function isElectronShellExpr(node) {
    const expr = unwrapExpression(node);
    if (!expr) return false;
    if (ts.isIdentifier(expr) && state.electronShellAliases.has(expr.text)) return true;
    if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      return accessedPropertyName(expr) === "shell" && isElectronModuleExpr(expr.expression);
    }
    return false;
  }

  function isElectronWindowCtorExpr(node) {
    const expr = unwrapExpression(node);
    if (!expr) return false;
    if (ts.isIdentifier(expr)) {
      return (
        expr.text === "BrowserWindow"
        || expr.text === "WebContentsView"
        || state.electronWindowCtors.has(expr.text)
      );
    }
    if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      const prop = accessedPropertyName(expr);
      return (
        (prop === "BrowserWindow" || prop === "WebContentsView")
        && isElectronModuleExpr(expr.expression)
      );
    }
    return false;
  }

  function isLiveKitModuleExpr(node) {
    const expr = unwrapModuleLoadExpression(node);
    if (!expr) return false;
    if (ts.isIdentifier(expr) && state.liveKitNamespaces.has(expr.text)) return true;
    return getLoadedModuleSpecifier(expr, state.requireAliases) === "livekit-client";
  }

  function isLiveKitRoomExpr(node) {
    const expr = unwrapExpression(node);
    if (!expr) return false;
    if (ts.isIdentifier(expr)) {
      return (
        state.liveKitRoomCtors.has(expr.text)
        || (state.importsLiveKitClient && expr.text === "Room")
      );
    }
    if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      return accessedPropertyName(expr) === "Room" && isLiveKitModuleExpr(expr.expression);
    }
    return false;
  }

  function isEmojiMartReactModuleExpr(node) {
    const expr = unwrapModuleLoadExpression(node);
    if (!expr) return false;
    if (ts.isIdentifier(expr) && state.emojiMartReactNamespaces.has(expr.text)) return true;
    return getLoadedModuleSpecifier(expr, state.requireAliases) === "@emoji-mart/react";
  }

  function isEmojiMartReactPickerExpr(node) {
    const expr = unwrapExpression(node);
    if (!expr) return false;
    if (ts.isIdentifier(expr) && state.emojiMartPickerTags.has(expr.text)) return true;
    if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      const prop = accessedPropertyName(expr);
      return (
        (prop === "Picker" || prop === "default")
        && isEmojiMartReactModuleExpr(expr.expression)
      );
    }
    return false;
  }

  function isEmojiMartDirectModuleExpr(node) {
    const expr = unwrapModuleLoadExpression(node);
    if (!expr) return false;
    if (ts.isIdentifier(expr) && state.emojiMartDirectNamespaces.has(expr.text)) return true;
    return getLoadedModuleSpecifier(expr, state.requireAliases) === "emoji-mart";
  }

  function isEmojiMartInitExpr(node) {
    const expr = unwrapExpression(node);
    if (!expr) return false;
    if (ts.isIdentifier(expr) && state.emojiMartInitFns.has(expr.text)) return true;
    if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      return accessedPropertyName(expr) === "init" && isEmojiMartDirectModuleExpr(expr.expression);
    }
    return false;
  }

  function isEmojiMartDirectPickerExpr(node) {
    const expr = unwrapExpression(node);
    if (!expr) return false;
    if (ts.isIdentifier(expr) && state.emojiMartDirectPickerCtors.has(expr.text)) return true;
    if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      return accessedPropertyName(expr) === "Picker" && isEmojiMartDirectModuleExpr(expr.expression);
    }
    return false;
  }

  function classifySourceExpr(node) {
    if (!node) return null;
    if (isElectronModuleExpr(node)) return "electron";
    if (isElectronShellExpr(node)) return "electron-shell";
    if (isLiveKitModuleExpr(node)) return "livekit";
    if (isNodeModuleExpr(node)) return "node-module";
    if (isEmojiMartReactModuleExpr(node)) return "emoji-mart-react";
    if (isEmojiMartDirectModuleExpr(node)) return "emoji-mart";
    if (isNavigatorExpr(node)) return "navigator";
    if (isGlobalObjectExpr(node)) return "global";
    return null;
  }

  function sourceKindFromModuleSpecifier(spec) {
    if (spec === "electron") return "electron";
    if (spec === "livekit-client") return "livekit";
    if (NODE_MODULE_SPECIFIERS.has(spec)) return "node-module";
    if (spec === "@emoji-mart/react") return "emoji-mart-react";
    if (spec === "emoji-mart") return "emoji-mart";
    return null;
  }

  function bindIdentifierFromExpr(localName, expr) {
    const unwrapped = unwrapExpression(expr);
    if (ts.isCallExpression(unwrapped) && isCreateRequireCallee(unwrapped.expression)) {
      state.requireAliases.add(localName);
      return;
    }
    const kind = classifySourceExpr(unwrapped);
    if (kind === "global") state.globalAliases.add(localName);
    else if (kind === "navigator") state.navigatorAliases.add(localName);
    else if (kind === "electron") state.electronNamespaces.add(localName);
    else if (kind === "electron-shell") state.electronShellAliases.add(localName);
    else if (kind === "livekit") {
      state.importsLiveKitClient = true;
      state.liveKitNamespaces.add(localName);
    } else if (kind === "node-module") state.moduleNamespaces.add(localName);
    else if (kind === "emoji-mart-react") {
      state.emojiMartReactNamespaces.add(localName);
      state.emojiMartPickerTags.add(localName);
    } else if (kind === "emoji-mart") state.emojiMartDirectNamespaces.add(localName);

    if (isCreateRequireCallee(unwrapped)) state.createRequireAliases.add(localName);
    if (isElectronWindowCtorExpr(unwrapped)) state.electronWindowCtors.add(localName);
    if (isLiveKitRoomExpr(unwrapped)) state.liveKitRoomCtors.add(localName);
    if (isEmojiMartReactPickerExpr(unwrapped)) state.emojiMartPickerTags.add(localName);
    if (isEmojiMartInitExpr(unwrapped)) state.emojiMartInitFns.add(localName);
    if (isEmojiMartDirectPickerExpr(unwrapped)) state.emojiMartDirectPickerCtors.add(localName);
  }

  function bindIdentifierForModule(localName, sourceKind) {
    if (sourceKind === "electron") state.electronNamespaces.add(localName);
    else if (sourceKind === "livekit") {
      state.importsLiveKitClient = true;
      state.liveKitNamespaces.add(localName);
    } else if (sourceKind === "node-module") state.moduleNamespaces.add(localName);
    else if (sourceKind === "emoji-mart-react") {
      state.emojiMartReactNamespaces.add(localName);
      state.emojiMartPickerTags.add(localName);
    } else if (sourceKind === "emoji-mart") state.emojiMartDirectNamespaces.add(localName);
  }

  function inspectBindingPattern(pattern, sourceKind, mode) {
    for (const element of pattern.elements) {
      const prop = element.propertyName
        ? propertyNameText(element.propertyName)
        : ts.isIdentifier(element.name)
          ? element.name.text
          : null;
      if (!prop) continue;
      const local = ts.isIdentifier(element.name) ? element.name.text : null;
      const nested = ts.isObjectBindingPattern(element.name) ? element.name : null;

      if (sourceKind === "global") {
        if (GLOBAL_NET_APIS.has(prop) && mode === "report") {
          report(
            element,
            `web-api:${prop}`,
            `unapproved destructuring of global network API "${prop}"`,
          );
        } else if (prop === "navigator") {
          if (local && mode === "collect") state.navigatorAliases.add(local);
          if (nested) inspectBindingPattern(nested, "navigator", mode);
        } else if (GLOBAL_OBJECTS.has(prop)) {
          if (local && mode === "collect") state.globalAliases.add(local);
          if (nested) inspectBindingPattern(nested, "global", mode);
        }
      } else if (sourceKind === "navigator") {
        if (prop === "sendBeacon" && mode === "report") {
          report(
            element,
            "web-api:navigator.sendBeacon",
            'unapproved destructuring of "navigator.sendBeacon"',
          );
        }
      } else if (sourceKind === "electron") {
        if (prop === "net" && mode === "report") {
          report(element, "electron:net", 'unapproved Electron "net" destructuring');
        } else if (prop === "crashReporter" && mode === "report") {
          report(
            element,
            "electron:crashReporter",
            'Electron "crashReporter" is forbidden (no crash telemetry)',
          );
        } else if (prop === "autoUpdater" && mode === "report") {
          report(element, "electron:updater", 'unapproved Electron "autoUpdater" destructuring');
        } else if (prop === "shell") {
          if (local && mode === "collect") state.electronShellAliases.add(local);
          if (nested) inspectBindingPattern(nested, "electron-shell", mode);
        } else if ((prop === "BrowserWindow" || prop === "WebContentsView") && local && mode === "collect") {
          state.electronWindowCtors.add(local);
        }
      } else if (sourceKind === "electron-shell") {
        if (prop === "openExternal" && mode === "report") {
          report(
            element,
            "electron:shell.openExternal",
            'unapproved destructuring of Electron "shell.openExternal"',
          );
        }
      } else if (sourceKind === "livekit") {
        if (prop === "Room") {
          if (local && mode === "collect") state.liveKitRoomCtors.add(local);
          if (mode === "report") {
            report(
              element,
              "renderer:livekit-transport",
              "loading livekit-client Room is forbidden (VoIP transport stays in Rust tungstn-core)",
            );
          }
        }
      } else if (sourceKind === "node-module") {
        if (prop === "createRequire" && local && mode === "collect") {
          state.createRequireAliases.add(local);
        }
      } else if (sourceKind === "emoji-mart-react") {
        if ((prop === "default" || prop === "Picker") && local && mode === "collect") {
          state.emojiMartPickerTags.add(local);
        }
      } else if (sourceKind === "emoji-mart") {
        if (prop === "init" && local && mode === "collect") {
          state.emojiMartInitFns.add(local);
        } else if (prop === "Picker" && local && mode === "collect") {
          state.emojiMartDirectPickerCtors.add(local);
        }
      }
    }
  }

  function inspectAssignmentObjectPattern(objLit, sourceKind) {
    for (const propNode of objLit.properties) {
      let prop = null;
      let nested = null;
      if (ts.isPropertyAssignment(propNode)) {
        prop = propertyNameText(propNode.name);
        const target = unwrapExpression(propNode.initializer);
        if (ts.isObjectLiteralExpression(target)) nested = target;
      } else if (ts.isShorthandPropertyAssignment(propNode)) {
        prop = propNode.name.text;
      }
      if (!prop) continue;

      if (sourceKind === "global") {
        if (GLOBAL_NET_APIS.has(prop)) {
          report(
            propNode,
            `web-api:${prop}`,
            `unapproved destructuring assignment of global network API "${prop}"`,
          );
        } else if (prop === "navigator" && nested) {
          inspectAssignmentObjectPattern(nested, "navigator");
        } else if (GLOBAL_OBJECTS.has(prop) && nested) {
          inspectAssignmentObjectPattern(nested, "global");
        }
      } else if (sourceKind === "navigator") {
        if (prop === "sendBeacon") {
          report(
            propNode,
            "web-api:navigator.sendBeacon",
            'unapproved destructuring assignment of "navigator.sendBeacon"',
          );
        }
      } else if (sourceKind === "electron") {
        if (prop === "net") report(propNode, "electron:net", 'unapproved Electron "net" access');
        else if (prop === "crashReporter") {
          report(propNode, "electron:crashReporter", 'Electron "crashReporter" is forbidden');
        } else if (prop === "autoUpdater") {
          report(propNode, "electron:updater", 'unapproved Electron "autoUpdater" access');
        } else if (prop === "shell" && nested) {
          inspectAssignmentObjectPattern(nested, "electron-shell");
        }
      } else if (sourceKind === "electron-shell") {
        if (prop === "openExternal") {
          report(
            propNode,
            "electron:shell.openExternal",
            'unapproved destructuring assignment of Electron "shell.openExternal"',
          );
        }
      } else if (sourceKind === "livekit") {
        if (prop === "Room") {
          report(
            propNode,
            "renderer:livekit-transport",
            "accessing livekit-client Room is forbidden (VoIP transport stays in Rust tungstn-core)",
          );
        }
      }
    }
  }

  // Pass 1: Fixed-point alias discovery (no reporting yet so multi-hop chains are complete).
  function collectAliases(node) {
    if (isTypeOnlyNode(node)) return;

    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      if (spec === "livekit-client") {
        state.importsLiveKitClient = true;
      }
      if (isImportOrExportRuntime(node) && node.importClause) {
        const sourceKind = sourceKindFromModuleSpecifier(spec);
        if (sourceKind) {
          if (node.importClause.name) {
            bindIdentifierForModule(node.importClause.name.text, sourceKind);
          }
          const bindings = node.importClause.namedBindings;
          if (bindings && ts.isNamespaceImport(bindings)) {
            bindIdentifierForModule(bindings.name.text, sourceKind);
          } else if (bindings && ts.isNamedImports(bindings)) {
            for (const element of bindings.elements) {
              if (element.isTypeOnly) continue;
              const imported = (element.propertyName ?? element.name).text;
              const local = element.name.text;
              if (sourceKind === "electron") {
                if (imported === "shell") state.electronShellAliases.add(local);
                else if (imported === "BrowserWindow" || imported === "WebContentsView") {
                  state.electronWindowCtors.add(local);
                }
              } else if (sourceKind === "livekit" && imported === "Room") {
                state.liveKitRoomCtors.add(local);
              } else if (sourceKind === "node-module" && imported === "createRequire") {
                state.createRequireAliases.add(local);
              } else if (
                sourceKind === "emoji-mart-react"
                && (imported === "Picker" || imported === "default")
              ) {
                state.emojiMartPickerTags.add(local);
              } else if (sourceKind === "emoji-mart") {
                if (imported === "init") state.emojiMartInitFns.add(local);
                else if (imported === "Picker") state.emojiMartDirectPickerCtors.add(local);
              }
            }
          }
        }
      }
      return;
    }

    if (
      ts.isExportDeclaration(node)
      && node.moduleSpecifier
      && ts.isStringLiteral(node.moduleSpecifier)
    ) {
      if (node.moduleSpecifier.text === "livekit-client") {
        state.importsLiveKitClient = true;
      }
      return;
    }

    if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && node.initializer) {
      if (ts.isIdentifier(node.name)) {
        bindIdentifierFromExpr(node.name.text, node.initializer);
      } else if (ts.isObjectBindingPattern(node.name)) {
        const sourceKind = classifySourceExpr(node.initializer);
        if (sourceKind) {
          inspectBindingPattern(node.name, sourceKind, "collect");
        }
      }
    }

    // Dynamic import("...").then((mod) => ...) / .then(({ ... }) => ...)
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const callee = unwrapExpression(node.expression);
      if (
        (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))
        && accessedPropertyName(callee) === "then"
      ) {
        const loadedSpec = getLoadedModuleSpecifier(callee.expression, state.requireAliases);
        const sourceKind = loadedSpec ? sourceKindFromModuleSpecifier(loadedSpec) : null;
        const callback = unwrapExpression(node.arguments[0]);
        if (
          sourceKind
          && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
          && callback.parameters.length >= 1
        ) {
          const firstParam = callback.parameters[0].name;
          if (ts.isIdentifier(firstParam)) {
            bindIdentifierForModule(firstParam.text, sourceKind);
          } else if (ts.isObjectBindingPattern(firstParam)) {
            inspectBindingPattern(firstParam, sourceKind, "collect");
          }
        }
      }
    }

    if (isDynamicImportCall(node) || isRequireLikeCall(node, state.requireAliases)) {
      const spec = staticStringValue(node.arguments[0]);
      if (spec === "livekit-client") {
        state.importsLiveKitClient = true;
      }
    }

    ts.forEachChild(node, collectAliases);
  }

  for (let pass = 0; pass < 6; pass += 1) {
    const before = totalBindingsCount();
    collectAliases(sourceFile);
    if (totalBindingsCount() === before) break;
  }

  function auditEmojiMartOptionsCall(node, argNode, label) {
    const optionsObj = argNode ? resolveObjectLiteral(argNode, node) : null;
    if (!optionsObj) {
      report(
        node,
        "renderer:emoji-mart-offline",
        `${label} must pass an explicit offline options object with data, set="native", and locale="en" (or i18n)`,
      );
      return;
    }
    const { propsMap, hasUnsafeSpread } = collectObjectLiteralProps(optionsObj, node);
    const issues = validateEmojiMartProps(propsMap, hasUnsafeSpread);
    if (issues.length > 0) {
      report(
        node,
        "renderer:emoji-mart-offline",
        `${label} must explicitly specify offline options: ${issues.join(", ")}`,
      );
    }
  }

  // Pass 2: Audit runtime imports, exports, destructurings, calls, constructors, and JSX.
  function visit(node) {
    if (isTypeOnlyNode(node)) return;

    // Static import declarations
    if (ts.isImportDeclaration(node)) {
      if (ts.isStringLiteral(node.moduleSpecifier) && isImportOrExportRuntime(node)) {
        const spec = node.moduleSpecifier.text;
        const nodeNetMod = normalizeNodeNetModule(spec);
        if (nodeNetMod) {
          report(
            node.moduleSpecifier,
            `node-net:${nodeNetMod}`,
            `unapproved Node networking module import "${spec}"`,
          );
        } else if (isElectronUpdaterSpecifier(spec)) {
          report(
            node.moduleSpecifier,
            "electron:updater",
            `unapproved electron-updater import "${spec}"`,
          );
        } else if (
          spec === "electron"
          && node.importClause?.namedBindings
          && ts.isNamedImports(node.importClause.namedBindings)
        ) {
          for (const element of node.importClause.namedBindings.elements) {
            if (element.isTypeOnly) continue;
            const imported = (element.propertyName ?? element.name).text;
            if (imported === "net") {
              report(element, "electron:net", 'unapproved Electron "net" import');
            } else if (imported === "crashReporter") {
              report(
                element,
                "electron:crashReporter",
                'Electron "crashReporter" is forbidden (no crash telemetry)',
              );
            } else if (imported === "autoUpdater") {
              report(element, "electron:updater", 'unapproved Electron "autoUpdater" import');
            }
          }
        } else if (
          spec === "livekit-client"
          && node.importClause?.namedBindings
          && ts.isNamedImports(node.importClause.namedBindings)
        ) {
          for (const element of node.importClause.namedBindings.elements) {
            if (element.isTypeOnly) continue;
            const imported = (element.propertyName ?? element.name).text;
            if (imported === "Room") {
              report(
                element,
                "renderer:livekit-transport",
                "importing runtime livekit-client Room is forbidden (VoIP transport stays in Rust tungstn-core)",
              );
            }
          }
        }
      }
      return;
    }

    // Static export declarations (including export * from "...")
    if (ts.isExportDeclaration(node)) {
      if (node.isTypeOnly) return;
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        if (isImportOrExportRuntime(node)) {
          const spec = node.moduleSpecifier.text;
          const nodeNetMod = normalizeNodeNetModule(spec);
          if (nodeNetMod) {
            report(
              node.moduleSpecifier,
              `node-net:${nodeNetMod}`,
              `unapproved Node networking module re-export "${spec}"`,
            );
          } else if (isElectronUpdaterSpecifier(spec)) {
            report(
              node.moduleSpecifier,
              "electron:updater",
              `unapproved electron-updater re-export "${spec}"`,
            );
          } else if (spec === "electron") {
            if (!node.exportClause || ts.isNamespaceExport(node.exportClause)) {
              report(
                node.moduleSpecifier,
                "electron:crashReporter",
                're-exporting the entire "electron" namespace exposes forbidden networking/telemetry APIs',
              );
            } else if (ts.isNamedExports(node.exportClause)) {
              for (const element of node.exportClause.elements) {
                if (element.isTypeOnly) continue;
                const exported = (element.propertyName ?? element.name).text;
                if (exported === "net") {
                  report(element, "electron:net", 'unapproved Electron "net" re-export');
                } else if (exported === "crashReporter") {
                  report(
                    element,
                    "electron:crashReporter",
                    'Electron "crashReporter" re-export is forbidden',
                  );
                } else if (exported === "autoUpdater") {
                  report(element, "electron:updater", 'unapproved Electron "autoUpdater" re-export');
                }
              }
            }
          } else if (spec === "livekit-client") {
            if (!node.exportClause || ts.isNamespaceExport(node.exportClause)) {
              report(
                node.moduleSpecifier,
                "renderer:livekit-transport",
                're-exporting the entire "livekit-client" namespace exposes forbidden Room transport',
              );
            } else if (ts.isNamedExports(node.exportClause)) {
              for (const element of node.exportClause.elements) {
                if (element.isTypeOnly) continue;
                const exported = (element.propertyName ?? element.name).text;
                if (exported === "Room") {
                  report(
                    element,
                    "renderer:livekit-transport",
                    're-exporting runtime "livekit-client" Room is forbidden',
                  );
                }
              }
            }
          }
        }
        return;
      }
    }

    if (ts.isExportSpecifier(node) && node.isTypeOnly) return;

    // Dynamic import(...) and require(...) / process.getBuiltinModule(...)
    if (isDynamicImportCall(node) || isRequireLikeCall(node, state.requireAliases)) {
      const spec = staticStringValue(node.arguments[0]);
      if (spec !== null) {
        const nodeNetMod = normalizeNodeNetModule(spec);
        if (nodeNetMod) {
          report(
            node,
            `node-net:${nodeNetMod}`,
            `unapproved dynamic Node networking module load "${spec}"`,
          );
        } else if (isElectronUpdaterSpecifier(spec)) {
          report(
            node,
            "electron:updater",
            `unapproved dynamic electron-updater load "${spec}"`,
          );
        }
      }
    }

    // Destructuring in VariableDeclaration or Parameter default initializer
    if (
      (ts.isVariableDeclaration(node) || ts.isParameter(node))
      && ts.isObjectBindingPattern(node.name)
      && node.initializer
    ) {
      const sourceKind = classifySourceExpr(node.initializer);
      if (sourceKind) {
        inspectBindingPattern(node.name, sourceKind, "report");
      }
    }

    // Dynamic import("...").then(({ ... }) => ...)
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const callee = unwrapExpression(node.expression);
      if (
        (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))
        && accessedPropertyName(callee) === "then"
      ) {
        const loadedSpec = getLoadedModuleSpecifier(callee.expression, state.requireAliases);
        const sourceKind = loadedSpec ? sourceKindFromModuleSpecifier(loadedSpec) : null;
        const callback = unwrapExpression(node.arguments[0]);
        if (
          sourceKind
          && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
          && callback.parameters.length >= 1
          && ts.isObjectBindingPattern(callback.parameters[0].name)
        ) {
          inspectBindingPattern(callback.parameters[0].name, sourceKind, "report");
        }
      }
    }

    // Assignment destructuring: ({ fetch: f } = globalThis), ({ navigator: { sendBeacon } } = window), etc.
    if (
      ts.isBinaryExpression(node)
      && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const lhs = unwrapExpression(node.left);
      const rhs = unwrapExpression(node.right);
      if (ts.isObjectLiteralExpression(lhs)) {
        const sourceKind = classifySourceExpr(rhs);
        if (sourceKind) {
          inspectAssignmentObjectPattern(lhs, sourceKind);
        }
      }
    }

    // PropertyAccessExpression and ElementAccessExpression checks
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const prop = accessedPropertyName(node);
      if (prop !== null) {
        if (isGlobalObjectExpr(node.expression) && GLOBAL_NET_APIS.has(prop)) {
          report(
            node,
            `web-api:${prop}`,
            `unapproved global network API access "${prop}"`,
          );
        } else if (isNavigatorExpr(node.expression) && prop === "sendBeacon") {
          report(
            node,
            "web-api:navigator.sendBeacon",
            'unapproved access to "navigator.sendBeacon"',
          );
        } else if (isElectronModuleExpr(node.expression)) {
          if (prop === "net") {
            report(node, "electron:net", 'unapproved Electron "net" access');
          } else if (prop === "crashReporter") {
            report(
              node,
              "electron:crashReporter",
              'Electron "crashReporter" is forbidden (no crash telemetry)',
            );
          } else if (prop === "autoUpdater") {
            report(node, "electron:updater", 'unapproved Electron "autoUpdater" access');
          }
        } else if (isElectronShellExpr(node.expression) && prop === "openExternal") {
          report(
            node,
            "electron:shell.openExternal",
            'unapproved Electron "shell.openExternal" access',
          );
        } else if (isLiveKitModuleExpr(node.expression) && prop === "Room") {
          report(
            node,
            "renderer:livekit-transport",
            "accessing livekit-client Room is forbidden (VoIP transport stays in Rust tungstn-core)",
          );
        }
      }
    }

    // CallExpression checks
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(node.expression);

      // Reflect.get(target, key)
      if (
        (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))
        && ts.isIdentifier(unwrapExpression(callee.expression))
        && unwrapExpression(callee.expression).text === "Reflect"
        && accessedPropertyName(callee) === "get"
        && node.arguments.length >= 2
      ) {
        const target = node.arguments[0];
        const prop = staticStringValue(node.arguments[1]);
        if (prop !== null) {
          if (isGlobalObjectExpr(target) && GLOBAL_NET_APIS.has(prop)) {
            report(node, `web-api:${prop}`, `unapproved Reflect.get access to "${prop}"`);
          } else if (isNavigatorExpr(target) && prop === "sendBeacon") {
            report(
              node,
              "web-api:navigator.sendBeacon",
              'unapproved Reflect.get access to "navigator.sendBeacon"',
            );
          } else if (isElectronModuleExpr(target)) {
            if (prop === "net") report(node, "electron:net", 'unapproved Electron "net" access');
            if (prop === "crashReporter") {
              report(node, "electron:crashReporter", 'Electron "crashReporter" is forbidden');
            }
            if (prop === "autoUpdater") {
              report(node, "electron:updater", 'unapproved Electron "autoUpdater" access');
            }
          } else if (isElectronShellExpr(target) && prop === "openExternal") {
            report(
              node,
              "electron:shell.openExternal",
              'unapproved Reflect.get access to "shell.openExternal"',
            );
          } else if (isLiveKitModuleExpr(target) && prop === "Room") {
            report(
              node,
              "renderer:livekit-transport",
              "accessing livekit-client Room via Reflect.get is forbidden",
            );
          }
        }
      }

      // livekit-client .connect(...) / .prepareConnection(...) safeguard (src/ and shared/)
      if (
        state.importsLiveKitClient
        && (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))
      ) {
        const method = accessedPropertyName(callee);
        if (method === "connect" || method === "prepareConnection") {
          report(
            node,
            "renderer:livekit-transport",
            `calling .${method}() in a livekit-client module is forbidden (VoIP transport stays in Rust tungstn-core)`,
          );
        }
      }

      // Direct emoji-mart init(...) offline options guard
      if (isEmojiMartInitExpr(callee)) {
        auditEmojiMartOptionsCall(node, node.arguments[0], "emoji-mart init()");
      }

      // React.createElement(Picker, { ... }) offline emoji-mart guard
      if (
        (state.emojiMartPickerTags.size > 0 || state.emojiMartReactNamespaces.size > 0)
        && node.arguments.length >= 1
      ) {
        const calleeName = ts.isIdentifier(callee)
          ? callee.text
          : (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))
            ? accessedPropertyName(callee)
            : null;
        if (calleeName === "createElement" && isEmojiMartReactPickerExpr(node.arguments[0])) {
          auditEmojiMartOptionsCall(node, node.arguments[1], "emoji-mart Picker");
        }
      }
    }

    // NewExpression checks: livekit Room, emoji-mart Picker, Electron BrowserWindow / WebContentsView
    if (ts.isNewExpression(node)) {
      const ctor = unwrapExpression(node.expression);
      if (isLiveKitRoomExpr(ctor)) {
        report(
          node,
          "renderer:livekit-transport",
          "constructing new Room(...) from livekit-client is forbidden (VoIP transport stays in Rust tungstn-core)",
        );
      }

      if (isEmojiMartDirectPickerExpr(ctor)) {
        auditEmojiMartOptionsCall(node, node.arguments?.[0], "new emoji-mart Picker()");
      }

      if (isElectronWindowCtorExpr(ctor) && !hasExplicitSpellcheckFalse(node)) {
        report(
          node,
          "electron:spellcheck-disabled",
          "BrowserWindow and WebContentsView must explicitly set webPreferences.spellcheck: false",
        );
      }
    }

    // JSX <Picker ... /> offline emoji-mart safeguard (including <EM.default /> and <EM.Picker />)
    if (
      (state.emojiMartPickerTags.size > 0 || state.emojiMartReactNamespaces.size > 0)
      && (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node))
    ) {
      const tagName = node.tagName;
      const isEmojiMartPicker = (
        ts.isIdentifier(tagName) && state.emojiMartPickerTags.has(tagName.text)
      ) || (
        ts.isPropertyAccessExpression(tagName)
        && ts.isIdentifier(tagName.expression)
        && state.emojiMartReactNamespaces.has(tagName.expression.text)
        && (tagName.name.text === "Picker" || tagName.name.text === "default")
      );
      if (isEmojiMartPicker) {
        const propsMap = new Map();
        let hasSpread = false;
        for (const attr of node.attributes.properties) {
          if (ts.isJsxSpreadAttribute(attr)) {
            hasSpread = true;
          } else if (ts.isJsxAttribute(attr) && ts.isIdentifier(attr.name)) {
            propsMap.set(attr.name.text, readJsxAttributeValue(attr));
          }
        }
        const issues = validateEmojiMartProps(propsMap, hasSpread);
        if (issues.length > 0) {
          report(
            node,
            "renderer:emoji-mart-offline",
            `<Picker> must explicitly pass offline props without spread overrides to prevent cdn.jsdelivr.net fallback: ${issues.join(", ")}`,
          );
        }
      }
    }

    // Bare value-position references to global network APIs (fetch, WebSocket, etc.)
    if (
      ts.isIdentifier(node)
      && GLOBAL_NET_APIS.has(node.text)
      && isValueIdentifierReference(node)
    ) {
      report(
        node,
        `web-api:${node.text}`,
        `unapproved network API reference "${node.text}"`,
      );
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  return { failures, matchedAllowlistKeys };
}

function isExternalUrl(rawValue) {
  const value = String(rawValue ?? "").trim();
  if (!value) return false;
  return /^(?:https?:\/\/|wss?:\/\/|\/\/)/i.test(value);
}

function stripCssCommentsPreserveNewlines(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "));
}

function stripHtmlCommentsPreserveNewlines(text) {
  return text.replace(/<!--[\s\S]*?-->/g, (match) => match.replace(/[^\n]/g, " "));
}

function lineNumberAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function auditCssText(rel, text) {
  const normalizedRel = rel.replaceAll("\\", "/");
  const stripped = stripCssCommentsPreserveNewlines(text);
  const failures = [];

  const urlRegex = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/gi;
  for (const match of stripped.matchAll(urlRegex)) {
    const rawUrl = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (isExternalUrl(rawUrl)) {
      const line = lineNumberAt(stripped, match.index ?? 0);
      failures.push(
        `${normalizedRel}:${line}: [asset:css-external-url] external URL "${rawUrl}" is forbidden in shipped CSS`,
      );
    }
  }

  // Allow both `@import "url"` and `@import"url"` (CSS Syntax Level 3) as well as `@import url(...)`.
  const importRegex = /@import(?:\s+url\(\s*|\s*(?=["'])|\s+)(?:"([^"]*)"|'([^']*)'|([^\s;)'"]+))/gi;
  for (const match of stripped.matchAll(importRegex)) {
    const rawUrl = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (isExternalUrl(rawUrl)) {
      const line = lineNumberAt(stripped, match.index ?? 0);
      failures.push(
        `${normalizedRel}:${line}: [asset:css-external-import] external @import "${rawUrl}" is forbidden in shipped CSS`,
      );
    }
  }

  return failures;
}

const HTML_RESOURCE_ATTRS = new Set([
  "src",
  "href",
  "xlink:href",
  "action",
  "poster",
  "data",
  "srcset",
  "ping",
]);
const LINK_NETWORK_RELS = new Set([
  "preconnect",
  "dns-prefetch",
  "preload",
  "prefetch",
  "prerender",
  "modulepreload",
  "stylesheet",
]);

function parseHtmlTagAttributes(attrSource) {
  const attrs = [];
  const attrRegex = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const match of attrSource.matchAll(attrRegex)) {
    const name = match[1].toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    attrs.push({ name, value });
  }
  return attrs;
}

export function auditHtmlText(rel, text) {
  const normalizedRel = rel.replaceAll("\\", "/");
  const withoutComments = stripHtmlCommentsPreserveNewlines(text);
  const failures = [];

  // Audit inline <style> blocks via the CSS auditor before masking raw-text element bodies.
  const styleBlockRegex = /<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi;
  for (const match of withoutComments.matchAll(styleBlockRegex)) {
    const cssBody = match[2] ?? "";
    const bodyStartOffset = (match.index ?? 0) + match[0].indexOf(">") + 1;
    const baseLine = lineNumberAt(withoutComments, bodyStartOffset) - 1;
    for (const cssFailure of auditCssText(normalizedRel, cssBody)) {
      const adjusted = cssFailure.replace(
        /^([^:]+):(\d+):/,
        (_all, file, lineStr) => `${file}:${Number(lineStr) + baseLine}:`,
      );
      failures.push(adjusted);
    }
  }

  // Mask <script> and <style> inner text (keeping opening tags intact so attributes are audited).
  const maskedHtml = withoutComments.replace(
    /(<(?:script|style)\b[^>]*>)([\s\S]*?)(<\/(?:script|style)\s*>)/gi,
    (_all, openTag, body, closeTag) => openTag + body.replace(/[^\n]/g, " ") + closeTag,
  );

  const tagRegex = /<([a-zA-Z][a-zA-Z0-9:-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)\/?>/g;
  for (const match of maskedHtml.matchAll(tagRegex)) {
    const tagName = match[1].toLowerCase();
    const attrSource = match[2] ?? "";
    const line = lineNumberAt(maskedHtml, match.index ?? 0);
    const attrs = parseHtmlTagAttributes(attrSource);
    const attrMap = new Map(attrs.map((entry) => [entry.name, entry.value]));

    if (tagName === "link") {
      const relTokens = (attrMap.get("rel") ?? "")
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
      const hasPreconnectOrDnsPrefetch = relTokens.some(
        (token) => token === "preconnect" || token === "dns-prefetch",
      );
      const href = attrMap.get("href") ?? "";
      if (hasPreconnectOrDnsPrefetch) {
        failures.push(
          `${normalizedRel}:${line}: [asset:html-link-hint] <link rel="${attrMap.get("rel")}"> is forbidden in offline shipped HTML`,
        );
      } else if (
        relTokens.some((token) => LINK_NETWORK_RELS.has(token))
        && isExternalUrl(href)
      ) {
        failures.push(
          `${normalizedRel}:${line}: [asset:html-external-link] <link rel="${attrMap.get("rel")}" href="${href}"> is forbidden in shipped HTML`,
        );
      }
    }

    if (
      tagName === "meta"
      && (attrMap.get("http-equiv") ?? "").trim().toLowerCase() === "refresh"
    ) {
      const content = attrMap.get("content") ?? "";
      const urlMatch = /(?:^|[;,\s])url\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i.exec(content);
      const targetUrl = (urlMatch?.[1] ?? urlMatch?.[2] ?? urlMatch?.[3] ?? "").trim();
      if (isExternalUrl(targetUrl)) {
        failures.push(
          `${normalizedRel}:${line}: [asset:html-meta-refresh] <meta http-equiv="refresh"> targeting external URL "${targetUrl}" is forbidden in shipped HTML`,
        );
      }
    }

    for (const { name, value } of attrs) {
      if (HTML_RESOURCE_ATTRS.has(name)) {
        const candidates = name === "srcset"
          ? value.split(",").map((part) => part.trim().split(/\s+/)[0] ?? "")
          : name === "ping"
            ? value.split(/\s+/).filter(Boolean)
            : [value];
        for (const candidate of candidates) {
          if (isExternalUrl(candidate)) {
            failures.push(
              `${normalizedRel}:${line}: [asset:html-external-url] external URL "${candidate}" in <${tagName} ${name}=...> is forbidden in shipped HTML`,
            );
          }
        }
      } else if (name === "style" && value) {
        for (const cssFailure of auditCssText(normalizedRel, value)) {
          const message = cssFailure.replace(/^[^:]+:\d+:\s*/, "");
          failures.push(`${normalizedRel}:${line}: ${message}`);
        }
      }
    }
  }

  return failures;
}

function extractNpmPackageNameFromKey(rawKey) {
  let key = String(rawKey).trim();
  if (key.startsWith("/")) key = key.slice(1);
  const parenIndex = key.indexOf("(");
  if (parenIndex !== -1) key = key.slice(0, parenIndex);
  if (key.startsWith("npm:")) key = key.slice(4);
  const atIndex = key.startsWith("@") ? key.indexOf("@", 1) : key.indexOf("@");
  return (atIndex === -1 ? key : key.slice(0, atIndex)).toLowerCase();
}

export function isDeniedNpmTelemetryPackage(packageName) {
  const normalized = String(packageName ?? "").trim().toLowerCase();
  if (!normalized) return false;
  if (DENIED_NPM_TELEMETRY_EXACT.has(normalized)) return true;
  return DENIED_NPM_TELEMETRY_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export function isDeniedCargoTelemetryCrate(crateName) {
  const normalized = String(crateName ?? "").trim().toLowerCase().replaceAll("_", "-");
  if (!normalized) return false;
  if (DENIED_CARGO_TELEMETRY_EXACT.has(normalized)) return true;
  return DENIED_CARGO_TELEMETRY_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export function auditPnpmLockText(text, rel = "desktop/pnpm-lock.yaml") {
  const parsed = loadYaml(text);
  if (!parsed || typeof parsed !== "object") {
    return [`${rel}: [deps:npm-telemetry] failed to parse pnpm-lock.yaml`];
  }

  const foundPackages = new Set();

  if (parsed.packages && typeof parsed.packages === "object") {
    for (const [key, pkgMeta] of Object.entries(parsed.packages)) {
      foundPackages.add(extractNpmPackageNameFromKey(key));
      if (pkgMeta && typeof pkgMeta === "object" && typeof pkgMeta.name === "string") {
        foundPackages.add(pkgMeta.name.trim().toLowerCase());
      }
    }
  }
  if (parsed.snapshots && typeof parsed.snapshots === "object") {
    for (const [key, snapMeta] of Object.entries(parsed.snapshots)) {
      foundPackages.add(extractNpmPackageNameFromKey(key));
      if (snapMeta && typeof snapMeta === "object" && typeof snapMeta.name === "string") {
        foundPackages.add(snapMeta.name.trim().toLowerCase());
      }
    }
  }
  if (parsed.importers && typeof parsed.importers === "object") {
    for (const importer of Object.values(parsed.importers)) {
      if (!importer || typeof importer !== "object") continue;
      for (const sectionName of ["dependencies", "devDependencies", "optionalDependencies"]) {
        const section = importer[sectionName];
        if (!section || typeof section !== "object") continue;
        for (const [depName, depSpec] of Object.entries(section)) {
          foundPackages.add(extractNpmPackageNameFromKey(depName));
          if (typeof depSpec === "string") {
            if (depSpec.startsWith("npm:")) {
              foundPackages.add(extractNpmPackageNameFromKey(depSpec));
            }
          } else if (depSpec && typeof depSpec === "object") {
            for (const field of [depSpec.specifier, depSpec.version]) {
              if (typeof field === "string" && field.startsWith("npm:")) {
                foundPackages.add(extractNpmPackageNameFromKey(field));
              }
            }
          }
        }
      }
    }
  }

  if (foundPackages.size === 0) {
    return [`${rel}: [deps:npm-telemetry] lockfile contained no resolved packages`];
  }

  const failures = [];
  for (const pkg of [...foundPackages].sort()) {
    if (isDeniedNpmTelemetryPackage(pkg)) {
      failures.push(
        `${rel}: [deps:npm-telemetry] denied telemetry/analytics/crash-reporting npm package "${pkg}" found in lockfile`,
      );
    }
  }
  return failures;
}

function stripTomlLineComment(rawLine) {
  let inBasic = false;
  let inLiteral = false;
  let escaped = false;
  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i];
    if (inBasic) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inBasic = false;
      }
      continue;
    }
    if (inLiteral) {
      if (ch === "'") inLiteral = false;
      continue;
    }
    if (ch === "#") return rawLine.slice(0, i);
    if (ch === '"') inBasic = true;
    else if (ch === "'") inLiteral = true;
  }
  return rawLine;
}

export function auditCargoLockText(text, rel = "Cargo.lock") {
  const failures = [];
  const crates = new Set();
  let inPackageBlock = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlLineComment(rawLine).trim();
    if (line === "[[package]]") {
      inPackageBlock = true;
      continue;
    }
    if (line.startsWith("[")) {
      inPackageBlock = false;
      continue;
    }
    if (!inPackageBlock) continue;
    const match = /^name\s*=\s*"([^"]+)"\s*$/.exec(line);
    if (match) {
      crates.add(match[1]);
    }
  }

  if (crates.size === 0) {
    return [`${rel}: [deps:cargo-telemetry] Cargo.lock contained no [[package]] entries`];
  }

  for (const crateName of [...crates].sort()) {
    if (isDeniedCargoTelemetryCrate(crateName)) {
      failures.push(
        `${rel}: [deps:cargo-telemetry] denied telemetry/analytics/crash-reporting Cargo crate "${crateName}" found in Cargo.lock`,
      );
    }
  }
  return failures;
}

export function runNetworkEgressAudit(options = {}) {
  const desktopRoot = resolve(options.desktopRoot ?? DEFAULT_DESKTOP_ROOT);
  const repoRoot = resolve(options.repoRoot ?? resolve(desktopRoot, ".."));
  const allowlist = options.allowlist ?? DEFAULT_EGRESS_ALLOWLIST;
  const failures = [];
  const matchedAllowlistKeys = new Set();

  // 1. Source AST audit across desktop/src, desktop/electron, desktop/shared
  const sourceFiles = SOURCE_SCAN_DIRS.flatMap((dir) =>
    collectFiles(join(desktopRoot, dir), (fullPath, name) => {
      if (!SOURCE_EXTENSIONS.has(extension(name))) return false;
      const rel = relative(desktopRoot, fullPath).replaceAll("\\", "/");
      return !isExcludedSourceFile(rel);
    }),
  );

  for (const filePath of sourceFiles) {
    const rel = relative(desktopRoot, filePath).replaceAll("\\", "/");
    const text = readFileSync(filePath, "utf8");
    const result = auditSourceText(rel, text, { allowlist });
    failures.push(...result.failures);
    for (const key of result.matchedAllowlistKeys) {
      matchedAllowlistKeys.add(key);
    }
  }

  // Enforce stale-allowlist detection so the allowlist stays tight and honest.
  for (const entry of allowlist) {
    const key = `${entry.file.replaceAll("\\", "/")}::${entry.rule}`;
    if (!matchedAllowlistKeys.has(key)) {
      failures.push(
        `stale allowlist entry: ${entry.file} [${entry.rule}] no longer matches any code (remove it from DEFAULT_EGRESS_ALLOWLIST)`,
      );
    }
  }

  // 2. Static HTML & CSS offline-asset audit
  const htmlFiles = [
    join(desktopRoot, "index.html"),
    join(desktopRoot, "screen-share-picker.html"),
    ...collectFiles(join(desktopRoot, "public"), (_fullPath, name) => extension(name) === ".html"),
  ].filter((filePath) => existsSync(filePath));

  const cssFiles = [
    ...collectFiles(join(desktopRoot, "src"), (_fullPath, name) => extension(name) === ".css"),
    ...collectFiles(join(desktopRoot, "public"), (_fullPath, name) => extension(name) === ".css"),
  ];

  for (const filePath of htmlFiles) {
    const rel = relative(desktopRoot, filePath).replaceAll("\\", "/");
    failures.push(...auditHtmlText(rel, readFileSync(filePath, "utf8")));
  }

  for (const filePath of cssFiles) {
    const rel = relative(desktopRoot, filePath).replaceAll("\\", "/");
    failures.push(...auditCssText(rel, readFileSync(filePath, "utf8")));
  }

  // 3. Telemetry / analytics / crash-reporting package denylist (pnpm-lock.yaml + Cargo.lock)
  const pnpmLockPath = join(desktopRoot, "pnpm-lock.yaml");
  if (!existsSync(pnpmLockPath)) {
    failures.push("desktop/pnpm-lock.yaml: [deps:npm-telemetry] lockfile missing");
  } else {
    failures.push(...auditPnpmLockText(readFileSync(pnpmLockPath, "utf8"), "desktop/pnpm-lock.yaml"));
  }

  const cargoLockPath = join(repoRoot, "Cargo.lock");
  if (!existsSync(cargoLockPath)) {
    failures.push("Cargo.lock: [deps:cargo-telemetry] lockfile missing");
  } else {
    failures.push(...auditCargoLockText(readFileSync(cargoLockPath, "utf8"), "Cargo.lock"));
  }

  return {
    failures,
    scannedSourceFiles: sourceFiles.length,
    scannedAssetFiles: htmlFiles.length + cssFiles.length,
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const result = runNetworkEgressAudit({
    desktopRoot: DEFAULT_DESKTOP_ROOT,
    repoRoot: DEFAULT_REPO_ROOT,
  });
  if (result.failures.length > 0) {
    console.error("Network egress / offline asset / telemetry audit failed:");
    console.error(result.failures.join("\n"));
    process.exit(1);
  }
  console.log(
    `[egress:check] OK (${result.scannedSourceFiles} source files, ${result.scannedAssetFiles} HTML/CSS assets, pnpm-lock.yaml + Cargo.lock)`,
  );
}
