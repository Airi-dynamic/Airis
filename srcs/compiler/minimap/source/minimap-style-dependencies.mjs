import postcss from "postcss";
import selectorParser from "postcss-selector-parser";
import { createMinimapCssAnalysisCache } from "./minimap-css-analysis-cache.mjs";
const controls = { "--font-scale": 1, "--code-font-scale": 2, "--dsl-font-scale": 4 };
const variables = (value) =>
  [...value.replace(/\/\*[\s\S]*?\*\//gu, "").matchAll(/var\(\s*(--[\w\u0080-\uffff-]+)/giu)].map(
    (match) => match[1],
  );
/** Conservative independence proof, not a sample at one font size. All custom
 * property definitions contribute edges, including inactive media branches.
 * A property may be reused only when no matching rule can consume that control. */
const fullPlans = createMinimapCssAnalysisCache(),
  boundaryPlans = createMinimapCssAnalysisCache();
export function minimapStyleDependencies(css, { boundaries = false } = {}) {
  // Body and sidebar styles alternate during production. Each exact sheet
  // keeps its own plan instead of evicting the previous consumer's sheet.
  return (boundaries ? boundaryPlans : fullPlans)(css, () => computeStyleDependencies(css, boundaries));
}
function computeStyleDependencies(css, boundaries) {
  const root = postcss.parse(css),
    edges = new Map(),
    masks = new Map(Object.entries(controls));
  root.walkDecls((decl) => {
    if (decl.prop.startsWith("--")) {
      const deps = edges.get(decl.prop) ?? new Set();
      for (const name of variables(decl.value)) deps.add(name);
      edges.set(decl.prop, deps);
      if (decl.value.includes("\\")) masks.set(decl.prop, 7);
    }
  });
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, deps] of edges) {
      let mask = masks.get(name) ?? 0;
      for (const dep of deps) mask |= masks.get(dep) ?? 0;
      if (mask !== (masks.get(name) ?? 0)) {
        masks.set(name, mask);
        changed = true;
      }
    }
  }
  for (const name of edges.keys()) if (!masks.has(name)) masks.set(name, 0);
  const maskOf = (value) =>
    value.includes("\\") ? 7 : variables(value).reduce((mask, name) => mask | (masks.get(name) ?? 0), 0);
  const rules = [];
  root.walkRules((rule) => {
    let mask = 0;
    for (const node of rule.nodes ?? [])
      if (node.type === "decl" && !node.prop.startsWith("--")) {
        if (
          boundaries &&
          !/^(?:margin|padding|border|gap|row-gap|(?:min-|max-)?(?:width|height|block-size|inline-size)|display|position|float|clear|align|justify|grid|flex|top|bottom|inset|transform|writing-mode|overflow|contain)/u.test(
            node.prop,
          )
        )
          continue;
        mask |= maskOf(node.value);
        // Relative box metrics consume inherited fonts even without an explicit
        // control reference. Keep that boundary conservative rather than guessing
        // how a neighbour's collapsed margin changes at an unbuilt combination.
        if (boundaries && /(?:\d|\))\s*(?:em|rem|ex|rex|ch|rch|cap|rcap|ic|ric|lh|rlh)\b/u.test(node.value))
          mask |= 7;
      }
    for (let node = rule.parent; node; node = node.parent)
      if (node.type === "atrule" && node.name === "container") mask |= 7;
    if (mask) {
      let selector = rule.selector;
      try {
        selector = selectorParser((tree) =>
          tree.walkPseudos((node) => {
            if (
              [
                "::before",
                "::after",
                "::marker",
                "::first-letter",
                "::first-line",
                ":hover",
                ":active",
                ":focus-visible",
                ":focus-within",
                ":focus",
              ].includes(node.value)
            )
              node.remove();
          }),
        ).processSync(selector);
      } catch {
        selector = "*";
      }
      if (selector.includes("\\")) selector = "*";
      rules.push([selector, mask]);
    }
  });
  return { version: 1, variables: [...masks], rules };
}
