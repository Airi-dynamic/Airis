type Conditions = { media: MediaQueryList[]; supports: [string, boolean][] };
let source = "",
  conditions: Conditions | null = null;

/** Match the conditions actually used by the delivered reader stylesheet.
 * CSSOM supplies parsed conditions only; authored declarations stay untouched.
 * Imports and escaped at-rules retain the conservative native fallback. */
function readConditions(css: string): Conditions | null {
  if (css === source) return conditions;
  source = css;
  conditions = null;
  if (!css || /@(?:import\b|[-a-z]*\\)/iu.test(css)) return null;
  try {
    const sheet = new CSSStyleSheet(),
      media = new Set<string>(),
      supports = new Set<string>();
    sheet.replaceSync(css);
    const visit = (rules: CSSRuleList) => {
      for (const rule of rules) {
        if (rule instanceof CSSMediaRule) media.add(rule.conditionText);
        if (rule instanceof CSSSupportsRule) supports.add(rule.conditionText);
        const children = (rule as CSSGroupingRule).cssRules;
        if (children) visit(children);
      }
    };
    visit(sheet.cssRules);
    conditions = {
      media: [...media].sort().map((query) => matchMedia(query)),
      supports: [...supports].sort().map((query) => [query, CSS.supports(query)]),
    };
  } catch {
    // An uninspectable environment cannot certify a prepared profile.
  }
  return conditions;
}

export function minimapCssEnvironment(css: string): string | null {
  const current = readConditions(css);
  // An inactive condition contributes no declarations. For example the live
  // code editor may add a print-only rule after native capture; it cannot
  // change screen pixels. Watch it below, and bind it if it becomes active.
  return current
    ? JSON.stringify([
        current.media.filter((query) => query.matches).map((query) => query.media),
        current.supports.filter(([, active]) => active).map(([query]) => query),
      ])
    : null;
}

/** A pointer, contrast or motion change need not resize the browser. Refresh
 * profile selection and the cold identity when any used condition changes. */
export function observeMinimapCssEnvironment(
  css: () => string,
  changed: () => void,
  signal: AbortSignal,
): () => string | null {
  let current: Conditions | null = null;
  const clear = () => {
    for (const query of current?.media ?? []) query.removeEventListener("change", changed);
    current = null;
  };
  signal.addEventListener("abort", clear, { once: true });
  return () => {
    const value = css(),
      next = readConditions(value);
    if (next !== current) {
      clear();
      if (!signal.aborted) {
        current = next;
        for (const query of current?.media ?? []) query.addEventListener("change", changed);
      }
    }
    return minimapCssEnvironment(value);
  };
}
