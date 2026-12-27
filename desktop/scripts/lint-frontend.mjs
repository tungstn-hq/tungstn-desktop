import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

const root = process.cwd();
const scanRoots = ["electron", "src"];
const sourceExtensions = new Set([".ts", ".tsx"]);
const strictMode = process.argv.includes("--strict");
const generatedFiles = new Set([
  "src/generated/bindings.ts",
  "src/generated/i18next.d.ts",
  "src/generated/resources.d.ts",
]);
const allowCoreCommands = new Set([
  "src/generated/bindings.ts",
  "src/core/bridge.ts",
  "src/core/bridge/common.ts",
]);
const directElectronApiAllowlist = [
  /^src\/generated\/bindings\.ts$/,
  /^src\/core\/platform\//,
  /^src\/electron\.d\.ts$/,
  /^electron\/preload\.ts$/,
];
const featureStateImportAllowlist = [
  {
    rel: /^src\/core\/events\/use-core-events\.ts$/,
    specifier: "@/features/timeline/state/timeline-store-access",
  },
  {
    rel: /^src\/stores\/client-store\.ts$/,
    specifier: "@/features/timeline/state/timeline-store-access",
  },
];
const nativeButtonAllowlist = new Map([
  [
    "src/components/ui/title-bar.tsx",
    "frameless-window controls require Electron no-drag behavior and exact platform dimensions",
  ],
  [
    "src/components/ui/sidebar.tsx",
    "the sidebar rail renders its hit target and interaction states through a pseudo-element",
  ],
]);
const allowedFeatureEntrypointImports = new Map([
  // Logout consumes the shared recovery save acknowledgement, scoped to setup.
  ["auth", new Set(["verification"])],
  ["context-actions", new Set(["invites"])],
  ["direct-messages", new Set(["profile"])],
  ["inbox", new Set(["direct-messages", "navigation", "shell", "timeline"])],
  ["navigation", new Set(["timeline"])],
  ["invites", new Set(["direct-messages"])],
  ["room-list", new Set([
    // The account footer shares auth's logout confirmation with account settings.
    "auth",
    "context-actions",
    "inbox",
    "navigation",
    "shell",
    "timeline",
    "direct-messages",
    "ignored-users",
    "invites",
    "permissions",
    // The account footer renders cached profile details and styled usernames.
    "profile",
    "room-members",
    "rooms",
    "soundboard",
    "spaces",
    "user-info-popover",
    // Risky logout opens the shared, generation-bound device/recovery setup.
    "verification",
    "voice",
  ])],
  ["room-members", new Set(["direct-messages", "ignored-users", "permissions"])],
  ["room-settings", new Set(["invites", "navigation", "notifications", "permissions", "profile", "room-members", "soundboard", "timeline"])],
  ["rooms", new Set(["context-actions", "navigation"])],
  ["settings", new Set(["profile", "auth", "notifications", "shell", "soundboard", "theming", "timeline", "verification", "voice"])],
  ["soundboard", new Set(["voice"])],
  ["user-info-popover", new Set(["profile", "room-members", "verification"])],
  ["shell", new Set([
    "context-actions",
    "direct-messages",
    "inbox",
    "navigation",
    "room-list",
    "room-settings",
    "settings",
    "spaces",
    "timeline",
    "user-info-popover",
    "verification",
    "voice",
  ])],
  ["spaces", new Set([
    "context-actions",
    "invites",
    "permissions",
    "room-settings",
    "rooms",
    "soundboard",
  ])],
  // Matrix links and search hits share the revisioned event navigation entrypoint.
  ["timeline", new Set(["context-actions", "navigation", "permissions", "profile", "room-members", "rooms", "user-info-popover", "verification", "voice"])],
  ["verification", new Set(["timeline"])],
  ["voice", new Set(["notifications", "permissions", "profile", "rooms", "soundboard"])],
]);
const oversizedBaseline = JSON.parse(
  readFileSync(join(root, "scripts/frontend-lint-baseline.json"), "utf8"),
).oversizedFiles;

function extension(file) {
  const index = file.lastIndexOf(".");
  return index === -1 ? "" : file.slice(index);
}

function collectSourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "electron-dist") {
        return [];
      }
      return collectSourceFiles(fullPath);
    }
    return sourceExtensions.has(extension(entry.name)) ? [fullPath] : [];
  });
}

function lineAndColumn(sourceFile, node) {
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return `${line + 1}:${character + 1}`;
}

function isGenerated(rel) {
  return generatedFiles.has(rel);
}

function isTestFile(rel) {
  return /\.test\.[cm]?[tj]sx?$/.test(rel);
}

function isDirectElectronApiAllowed(rel) {
  return directElectronApiAllowlist.some((pattern) => pattern.test(rel));
}

function isFeatureStateImportAllowed(rel, sourceFeature, targetFeature, specifier) {
  if (sourceFeature === targetFeature) return true;
  return featureStateImportAllowlist.some((entry) => (
    entry.specifier === specifier && entry.rel.test(rel)
  ));
}

function isFeatureEntrypointImportAllowed(sourceFeature, targetFeature) {
  return allowedFeatureEntrypointImports.get(sourceFeature)?.has(targetFeature) === true;
}

function isHookName(name) {
  return /^use[A-Z0-9]/.test(name);
}

function isHookCall(node) {
  if (!ts.isCallExpression(node)) return false;
  if (ts.isIdentifier(node.expression)) return isHookName(node.expression.text);
  if (ts.isPropertyAccessExpression(node.expression)) return isHookName(node.expression.name.text);
  return false;
}

function isNestedFunction(node) {
  return ts.isFunctionExpression(node)
    || ts.isArrowFunction(node)
    || ts.isFunctionDeclaration(node)
    || ts.isMethodDeclaration(node)
    || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node);
}

function containsConditionalExpression(node) {
  let found = false;
  node.forEachChild((child) => {
    if (found) return;
    if (ts.isConditionalExpression(child)) {
      found = true;
      return;
    }
    found = containsConditionalExpression(child);
  });
  return found;
}

function lintSyntax(sourceFile, rel, failures, migrationWarnings) {
  if (isGenerated(rel)) return;

  function visit(node, context) {
    if (ts.isConditionalExpression(node)) {
      if (containsConditionalExpression(node.whenTrue) || containsConditionalExpression(node.whenFalse)) {
        failures.push(`${rel}:${lineAndColumn(sourceFile, node)}: replace nested ternary with named render state or lookup`);
      }
      visit(node.condition, { ...context, conditionalDepth: context.conditionalDepth + 1 });
      visit(node.whenTrue, { ...context, conditionalDepth: context.conditionalDepth + 1 });
      visit(node.whenFalse, { ...context, conditionalDepth: context.conditionalDepth + 1 });
      return;
    }

    if (ts.isIfStatement(node)) {
      visit(node.expression, { ...context, conditionalDepth: context.conditionalDepth + 1 });
      visit(node.thenStatement, { ...context, conditionalDepth: context.conditionalDepth + 1 });
      if (node.elseStatement) {
        visit(node.elseStatement, { ...context, conditionalDepth: context.conditionalDepth + 1 });
      }
      return;
    }

    if (
      ts.isForStatement(node)
      || ts.isForInStatement(node)
      || ts.isForOfStatement(node)
      || ts.isWhileStatement(node)
      || ts.isDoStatement(node)
      || ts.isSwitchStatement(node)
    ) {
      ts.forEachChild(node, (child) => {
        visit(child, { ...context, loopDepth: context.loopDepth + 1 });
      });
      return;
    }

    if (isNestedFunction(node)) {
      ts.forEachChild(node, (child) => {
        visit(child, {
          ...context,
          functionDepth: context.functionDepth + 1,
          nestedFunctionDepth: context.functionDepth > 0
            ? context.nestedFunctionDepth + 1
            : context.nestedFunctionDepth,
        });
      });
      return;
    }

    if (!isTestFile(rel) && isHookCall(node)) {
      if (context.functionDepth === 0) {
        failures.push(`${rel}:${lineAndColumn(sourceFile, node)}: React hook call is outside a component or custom hook`);
      }
      if (context.conditionalDepth > 0 || context.loopDepth > 0 || context.nestedFunctionDepth > 0) {
        failures.push(`${rel}:${lineAndColumn(sourceFile, node)}: React hook call must stay at the top level`);
      }
    }

    ts.forEachChild(node, (child) => visit(child, context));
  }

  visit(sourceFile, {
    conditionalDepth: 0,
    functionDepth: 0,
    loopDepth: 0,
    nestedFunctionDepth: 0,
  });
}

function identifierIsTypeOnly(node) {
  let current = node.parent;

  while (current) {
    if (
      ts.isTypeNode(current)
      || ts.isInterfaceDeclaration(current)
      || ts.isTypeAliasDeclaration(current)
      || ts.isImportTypeNode(current)
      || ts.isTypeParameterDeclaration(current)
    ) {
      return true;
    }
    if (ts.isExpressionWithTypeArguments(current)) {
      return true;
    }
    if (ts.isImportSpecifier(current) || ts.isImportClause(current) || ts.isNamespaceImport(current)) {
      return true;
    }
    if (ts.isJsxTagNameExpression(current) || ts.isCallExpression(current) || ts.isPropertyAccessExpression(current)) {
      return false;
    }
    if (ts.isExpressionStatement(current) || ts.isVariableDeclaration(current) || ts.isReturnStatement(current)) {
      return false;
    }
    current = current.parent;
  }

  return false;
}

function lintTypeImports(sourceFile, rel, migrationWarnings) {
  if (isGenerated(rel)) return;

  const valueImports = new Map();
  const identifiers = [];

  function collect(node) {
    if (ts.isImportDeclaration(node) && node.importClause && !node.importClause.isTypeOnly) {
      if (node.importClause.name) {
        valueImports.set(node.importClause.name.text, node.importClause.name);
      }
      const bindings = node.importClause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const specifier of bindings.elements) {
          if (!specifier.isTypeOnly) {
            valueImports.set(specifier.name.text, specifier.name);
          }
        }
      }
    }
    if (ts.isIdentifier(node)) identifiers.push(node);
    ts.forEachChild(node, collect);
  }

  collect(sourceFile);

  for (const [name, importNode] of valueImports.entries()) {
    const uses = identifiers.filter((identifier) => {
      if (identifier === importNode) return false;
      if (identifier.text !== name) return false;
      return !ts.isImportSpecifier(identifier.parent) && !ts.isImportClause(identifier.parent);
    });
    if (uses.length > 0 && uses.every(identifierIsTypeOnly)) {
      migrationWarnings.push(`${rel}:${lineAndColumn(sourceFile, importNode)}: use import type for ${name}`);
    }
  }
}

function lintImports(sourceFile, rel, failures, migrationWarnings) {
  if (isGenerated(rel)) return;

  sourceFile.forEachChild((node) => {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) return;

    const specifier = node.moduleSpecifier.text;
    if ((rel.startsWith("src/features/") || rel.startsWith("src/stores/")) && specifier === "@/core/bridge") {
      failures.push(`${rel}:${lineAndColumn(sourceFile, node.moduleSpecifier)}: import a bridge domain instead of the bridge barrel`);
    }

    const sourceFeature = /^src\/features\/([^/]+)\//.exec(rel)?.[1] ?? null;
    const targetFeatureState = /^@\/features\/([^/]+)\/state\/(.+)$/.exec(specifier);
    if (
      targetFeatureState
      && !isFeatureStateImportAllowed(rel, sourceFeature, targetFeatureState[1], specifier)
    ) {
      migrationWarnings.push(`${rel}:${lineAndColumn(sourceFile, node.moduleSpecifier)}: feature-private state imports must stay inside the owning feature or use an approved access module`);
    }

    const targetFeature = /^@\/features\/([^/]+)(?:\/(.+))?$/.exec(specifier);
    if (!sourceFeature || !targetFeature || sourceFeature === targetFeature[1]) return;

    const targetPath = targetFeature[2] ?? "";
    if (targetPath.length > 0 && targetPath !== "index") {
      failures.push(`${rel}:${lineAndColumn(sourceFile, node.moduleSpecifier)}: cross-feature import must use ${targetFeature[1]}'s public entrypoint`);
      return;
    }

    if (!isFeatureEntrypointImportAllowed(sourceFeature, targetFeature[1])) {
      failures.push(`${rel}:${lineAndColumn(sourceFile, node.moduleSpecifier)}: cross-feature import from ${sourceFeature} to ${targetFeature[1]} must be documented in allowedFeatureEntrypointImports`);
    }
  });
}

function lintNativeButtons(sourceFile, rel, failures) {
  if (isGenerated(rel) || isTestFile(rel) || nativeButtonAllowlist.has(rel)) return;

  function visit(node) {
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node))
      && ts.isIdentifier(node.tagName)
      && node.tagName.text === "button"
    ) {
      failures.push(
        `${rel}:${lineAndColumn(sourceFile, node)}: compose the shared Button primitive or add a reviewed native-button exception`,
      );
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
}

function lintButtonSemanticOverrides(rel, text, failures) {
  if (rel === "src/components/ui/button.tsx" || isTestFile(rel)) return;
  if (
    text.includes(
      "text-destructive hover:bg-destructive/10 hover:text-destructive focus-visible:ring-destructive/30",
    )
  ) {
    failures.push(`${rel}: use Button variant=\"destructive-ghost\" instead of rebuilding its semantic states`);
  }
}

function reviewFileSize(rel, text, reviewNotes) {
  if (isGenerated(rel)) return;

  const lineCount = text.endsWith("\n")
    ? text.split("\n").length - 1
    : text.split("\n").length;
  // Architecture rules make physical size a review prompt, including in strict
  // mode. Splitting a cohesive module solely to meet a count obscures ownership.
  if (lineCount > 800) {
    const reason = oversizedBaseline[rel] ? ` (${oversizedBaseline[rel]})` : "";
    reviewNotes.push(`${rel}: ${lineCount} lines; review module cohesion${reason}`);
  }
}

const failures = [];
const migrationWarnings = [];
const reviewNotes = [];
const files = scanRoots.flatMap((rootDir) => collectSourceFiles(join(root, rootDir)));

for (const file of files) {
  const rel = relative(root, file).replaceAll("\\", "/");
  const text = readFileSync(file, "utf8");
  const sourceFile = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);

  if (text.includes("electronAPI.invoke")) {
    failures.push(`${rel}: do not use generic electronAPI.invoke`);
  }
  if (!allowCoreCommands.has(rel) && text.includes("electronAPI.coreCommands")) {
    failures.push(`${rel}: route sidecar commands through src/core/bridge.ts`);
  }
  if (!isGenerated(rel) && /\beslint-disable(?:-next-line|-line)?\b/.test(text)) {
    migrationWarnings.push(`${rel}: eslint disable comments must be removed or documented before strict lint mode`);
  }
  if (text.includes("window.electronAPI") && !isDirectElectronApiAllowed(rel)) {
    migrationWarnings.push(`${rel}: direct window.electronAPI access must move behind src/core/platform`);
  }

  reviewFileSize(rel, text, reviewNotes);
  lintSyntax(sourceFile, rel, failures, migrationWarnings);
  lintImports(sourceFile, rel, failures, migrationWarnings);
  lintNativeButtons(sourceFile, rel, failures);
  lintButtonSemanticOverrides(rel, text, failures);
  lintTypeImports(sourceFile, rel, migrationWarnings);
}

if (reviewNotes.length > 0) {
  console.warn(["Frontend cohesion review notes (advisory):", ...reviewNotes].join("\n"));
}

if (strictMode && migrationWarnings.length > 0) {
  failures.push(...migrationWarnings);
}

if (migrationWarnings.length > 0 && !strictMode) {
  console.warn(["Frontend maintainability warnings:", ...migrationWarnings].join("\n"));
}

if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}
