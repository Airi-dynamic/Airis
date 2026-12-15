import { mirrorReadingCss } from "./minimap-css";
type DependencyPlan = { version: number; variables: [string, number][]; rules: [string, number][] };
const plans = new WeakMap<DependencyPlan, { variables: Map<string, number>; rules: [string, number][] }>();
/** Evaluate build-time selector dependencies against the native paint tree,
 * including inherited ancestor rules. Ambiguous syntax invalidates reuse. */
export function nativeFontDependencies(element: HTMLElement, plan?: DependencyPlan): number {
  if (!plan || plan.version !== 1) return 7;
  let prepared = plans.get(plan);
  if (!prepared) {
    prepared = {
      variables: new Map(plan.variables),
      rules: plan.rules.map(([selector, mask]) => [
        mirrorReadingCss(selector + "{}", "[data-minimap-root]").slice(0, -2),
        mask,
      ]),
    };
    plans.set(plan, prepared);
  }
  let mask = 0;
  for (const [selector, dependencies] of prepared.rules) {
    if ((mask & dependencies) === dependencies) continue;
    try {
      if (
        element.matches(selector) ||
        element.querySelector(selector) ||
        element.parentElement?.closest(selector)
      )
        mask |= dependencies;
    } catch {
      mask |= dependencies;
    }
  }
  const nodes = [element, ...element.querySelectorAll<HTMLElement>("[style],style")];
  for (let parent = element.parentElement; parent; parent = parent.parentElement) nodes.push(parent);
  for (const node of nodes) {
    const text = node.tagName === "STYLE" ? (node.textContent ?? "") : (node.getAttribute("style") ?? "");
    if (text.includes("\\")) {
      mask |= 7;
      continue;
    }
    for (const match of text.replace(/\/\*[\s\S]*?\*\//gu, "").matchAll(/var\(\s*(--[\w\u0080-\uffff-]+)/giu))
      mask |= prepared.variables.get(match[1]) ?? 7;
  }
  // Source-context shells are ordinary author DOM: their descendants already
  // contribute code/prose dependencies above. A shell alone must not add a DSL
  // control and turn every source excerpt into a three-axis layout product.
  // Procedural DSL still conservatively retains all controls until its native
  // layout implementation supplies a narrower dependency contract.
  if (element.querySelector("[data-diagram],[data-chain],.custom-block")) mask |= 7;
  return mask;
}
