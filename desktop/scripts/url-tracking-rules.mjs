import { RuleGenerator, RuleParser } from "@adguard/agtree";
import { Engine, NetworkRule, RuleFactory } from "@adguard/tsurlfilter";

export const RULE_SOURCE = "https://filters.adtidy.org/extension/chromium/filters/17.txt";
export const LICENSE_SOURCE = "https://raw.githubusercontent.com/AdguardTeam/AdguardFilters/master/LICENSE";
export const ADAPTER_VERSION = 1;

// These conditions describe a direct GET document navigation. $domain is the
// destination's document context, never the app's origin or a Matrix sender.
const supportedModifiers = new Set([
  "removeparam", "domain", "to", "denyallow", "match-case", "important", "badfilter", "method",
  "document", "doc", "subdocument", "script", "stylesheet", "image", "media", "font",
  "object", "xmlhttprequest", "websocket", "ping", "other", "urlblock", "genericblock",
]);
const unavailableContext = new Set(["app", "third-party", "first-party"]);

export function classifyRules(source) {
  const rules = [];
  const exceptions = [];
  const excluded = [];
  const widenedExceptions = [];
  let sourceRules = 0;

  for (const [index, line] of source.split(/\r?\n/).entries()) {
    if (/^\s*!#/.test(line)) throw new Error(`Unresolved directive at line ${index + 1}`);
    const node = RuleParser.parse(line);
    if (!node || node.category === "Comment" || node.type === "EmptyRule") continue;
    sourceRules += 1;
    const exclude = (reason) => excluded.push({ line: index + 1, reason, rule: line });
    if (node.type === "ElementHidingRule") {
      exclude("cosmetic action");
      continue;
    }
    if (node.type !== "NetworkRule") throw new Error(`Unreviewed rule type ${node.type} at line ${index + 1}`);
    const modifiers = node.modifiers?.children ?? [];
    const removal = modifiers.find((modifier) => modifier.name.value === "removeparam");
    const names = modifiers.map((modifier) => modifier.name.value);
    if (!removal && !node.exception && names.every((name) => supportedModifiers.has(name) || name === "removeheader")) {
      exclude(names.includes("removeheader") ? "header action" : "blocking action");
      continue;
    }
    for (const name of names) {
      if (!supportedModifiers.has(name) && !unavailableContext.has(name)) {
        throw new Error(`Unreviewed modifier ${name} at line ${index + 1}`);
      }
    }
    if (!removal && !node.exception) throw new Error(`Unreviewed action at line ${index + 1}`);
    // Keep all exceptions, including empty/negated removeparam, document and
    // urlblock exceptions. Never turn an exception into a removal action.
    const value = removal?.value?.value ?? "";
    if (removal && !node.exception && (!value || value.startsWith("~"))) {
      exclude("remove-all or keep-only action");
      continue;
    }
    let selected = line;
    if (names.some((name) => unavailableContext.has(name))) {
      if (!node.exception) {
        exclude("unavailable initiator or app context");
        continue;
      }
      // Conservatively widen the exception: protect the parameter whenever the
      // remaining destination conditions match, regardless of unknown context.
      node.modifiers.children = modifiers.filter((modifier) => !unavailableContext.has(modifier.name.value));
      selected = RuleGenerator.generate(node);
      widenedExceptions.push({ line: index + 1, original: line, rule: selected });
    }
    const parsed = RuleFactory.createRule(selected, 17);
    if (!(parsed instanceof NetworkRule)) throw new Error(`Engine rejected line ${index + 1}`);
    rules.push(selected);
    if (node.exception) exceptions.push(line);
  }

  const content = `${rules.join("\n")}\n`;
  const engine = Engine.createSync({ filters: [{ id: 17, content, ignoreCosmetic: true, ignoreJS: true }] });
  if (engine.getConversionErrors().length > 0) throw new Error("Engine reported rule conversion errors");
  const reasons = {};
  for (const { reason } of excluded) reasons[reason] = (reasons[reason] ?? 0) + 1;
  return {
    content,
    exceptions,
    report: { adapterVersion: ADAPTER_VERSION, sourceRules, selectedRules: rules.length, exceptions: exceptions.length, reasons, excluded, widenedExceptions },
  };
}
