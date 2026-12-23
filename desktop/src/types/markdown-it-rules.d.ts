// The pinned markdown-it package exposes these rule modules; @types/markdown-it
// only declares the parser-level rule signatures.
declare module "markdown-it/lib/rules_block/paragraph.mjs" {
    import type { RuleBlock } from "markdown-it/lib/parser_block.mjs";
    const rule: RuleBlock;
    export default rule;
}
declare module "markdown-it/lib/rules_block/heading.mjs" {
    import type { RuleBlock } from "markdown-it/lib/parser_block.mjs";
    const rule: RuleBlock;
    export default rule;
}
declare module "markdown-it/lib/rules_block/lheading.mjs" {
    import type { RuleBlock } from "markdown-it/lib/parser_block.mjs";
    const rule: RuleBlock;
    export default rule;
}
declare module "markdown-it/lib/rules_block/reference.mjs" {
    import type { RuleBlock } from "markdown-it/lib/parser_block.mjs";
    const rule: RuleBlock;
    export default rule;
}
declare module "markdown-it/lib/rules_inline/link.mjs" {
    import type { RuleInline } from "markdown-it/lib/parser_inline.mjs";
    const rule: RuleInline;
    export default rule;
}
declare module "markdown-it/lib/rules_inline/backticks.mjs" {
    import type { RuleInline } from "markdown-it/lib/parser_inline.mjs";
    const rule: RuleInline;
    export default rule;
}
declare module "markdown-it/lib/rules_inline/autolink.mjs" {
    import type { RuleInline } from "markdown-it/lib/parser_inline.mjs";
    const rule: RuleInline;
    export default rule;
}
