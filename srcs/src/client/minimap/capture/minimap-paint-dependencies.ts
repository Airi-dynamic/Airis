import { readingLiveCss, normalizeReadingCss } from "../../reading/windows/reading-render-native";
import { CODE_PROJECTION_CSS } from "../../code/code-projection.mjs";
import { portableIndexCodec } from "../../../shared/search/index-codec.mjs";
import type { LogicalPaintInputs } from "../../logical/map/logical-paint-inputs";
import type {
  LogicalDocument,
  LogicalDocumentInterval,
  LogicalDocumentPaths,
} from "../../logical/logical-document";
import type { LogicalRange } from "../../logical/logical-range";
import type { LogicalMapTransition } from "../../logical/map/logical-reading-map";
import { logicalMapStateOwner } from "../../logical/map/logical-map-state-owner";
import { createReaderTaskBudget } from "../../virtual/cooperative-yield";

type Relation = { subject: string; predicate?: string; direct: boolean; parent: boolean; selector?: string };
type CssFacts = {
  identity: string;
  relations: Relation[];
  opaque: string[];
  opaqueRules: { scope: string; selector: string; reason: string }[];
  rootStylePredicates: string[];
  rootStyleOpaque: boolean;
};
export type NativePaintBox = {
  key: string;
  style: string;
  interior: boolean;
  edge: number;
  top: number;
  bottom: number;
  debug?: Record<string, unknown>;
};
type NativeStyleValues = { values: [string, string][]; omitted: Set<string> }[];
// Only reader-timing keeps the root's computed values long enough to
// compare native/live preparation. They are neither pixel authority nor output.
const diagnosticRootStyles = new WeakMap<NativePaintBox, NativeStyleValues>();
export type NativePaintRelation = {
  key: string;
  scope: string;
  predicate?: string;
  direct: boolean;
  matches: boolean;
};
export type NativePaintEvidence = {
  css: string;
  range: LogicalDocumentInterval;
  crossingPaint: boolean;
  /** Flow dependencies of the native boundary support, not extra content. */
  support: (LogicalDocumentInterval & {
    top?: number;
    bottom?: number;
    normalFlow?: boolean;
    emptyText?: true;
    debug?: Record<string, unknown>;
  })[];
  /** An actual ancestor clip can bound paint that leaves its own flow row.
   * Missing bounds retain the native window as the smallest proven scope. */
  overflow: (LogicalDocumentInterval & { top?: number; bottom?: number })[];
  boxes: NativePaintBox[];
  relations: NativePaintRelation[];
  rows: { from: number; to: number; boxes: string[] }[];
};
let previousCss = "",
  previousFacts: CssFacts | undefined;

/** CSSOM owns escaped names and rule boundaries. This small selector walk
 * only locates conditional subjects; unsupported conditions keep their real
 * native scope opaque instead of claiming selector independence. */
function parts(text: string, separator: (character: string) => boolean): string[] {
  const result: string[] = [];
  let start = 0,
    depth = 0,
    quote = "";
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (char === "\\") {
      at++;
      continue;
    }
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "(" || char === "[") depth++;
    else if (char === ")" || char === "]") depth--;
    else if (!depth && separator(char)) {
      if (at > start) result.push(text.slice(start, at));
      result.push(char);
      start = at + 1;
    }
  }
  if (start < text.length) result.push(text.slice(start));
  return result;
}
function compound(text: string): { subject: string; pseudos: string[] } {
  let subject = "",
    at = 0;
  const pseudos: string[] = [];
  while (at < text.length) {
    if (text[at] === "\\") {
      subject += text.slice(at, at + 2);
      at += 2;
      continue;
    }
    if (text[at] === "[") {
      let end = at + 1,
        quote = "";
      for (; end < text.length; end++) {
        if (text[end] === "\\") {
          end++;
          continue;
        }
        if (quote) {
          if (text[end] === quote) quote = "";
        } else if (text[end] === '"' || text[end] === "'") quote = text[end];
        else if (text[end] === "]") break;
      }
      subject += text.slice(at, end + 1);
      at = end + 1;
      continue;
    }
    if (text[at] !== ":") {
      subject += text[at++];
      continue;
    }
    const start = at++;
    if (text[at] === ":") at++;
    while (at < text.length && /[\w-]/u.test(text[at])) at++;
    if (text[at] === "(") {
      let depth = 1,
        quote = "";
      for (at++; at < text.length && depth; at++) {
        const char = text[at];
        if (char === "\\") {
          at++;
          continue;
        }
        if (quote) {
          if (char === quote) quote = "";
          continue;
        }
        if (char === '"' || char === "'") quote = char;
        else if (char === "(") depth++;
        else if (char === ")") depth--;
      }
    }
    pseudos.push(text.slice(start, at));
  }
  return { subject: subject || "*", pseudos };
}
function hostPseudos(pseudos: string[]): string[] {
  const element = pseudos.findIndex((pseudo) =>
    /^::|^:(?:before|after|first-line|first-letter)$/iu.test(pseudo),
  );
  return element < 0 ? pseudos : pseudos.slice(0, element);
}
/** Conditions on the host itself are covered by its changed owner. Relations
 * additionally observe children or peers. A functional selector keeps its
 * actual target: `.content table` never makes `.content` a table candidate. */
function relationCondition(predicate: string): { parent: boolean; opaque: boolean } | null {
  const has = /^:has\(([^]*)\)$/iu.exec(predicate);
  if (has)
    return {
      parent: parts(has[1], (char) => char === ",").some((choice) => /^[+~]/u.test(choice.trim())),
      opaque: false,
    };
  if (/^:(?:empty|nth-|first-|last-|only-)/iu.test(predicate))
    return { parent: !/^:empty/iu.test(predicate), opaque: false };
  const alternatives = /^:(?:is|where|not)\(([^]*)\)$/iu.exec(predicate);
  if (!alternatives) return null;
  let related = false,
    parent = false,
    opaque = false;
  for (const choice of parts(alternatives[1], (char) => char === ",")) {
    if (choice === ",") continue;
    const tokens = parts(choice.trim(), (char) => /[\s>+~]/u.test(char)).filter((token) => token.trim());
    for (let at = 0; at < tokens.length; at++) {
      const token = tokens[at];
      if (/^[+~]$/u.test(token)) {
        related = parent = true;
        // A relation on an ancestor within an alternative cannot be checked
        // against the target's own parent. Keep only that target opaque.
        opaque ||= at + 1 !== tokens.length - 1;
        continue;
      }
      if (token === ">") continue;
      for (const nested of hostPseudos(compound(token).pseudos)) {
        const condition = relationCondition(nested);
        if (!condition) continue;
        related = true;
        parent ||= condition.parent;
        opaque ||= condition.opaque || at !== tokens.length - 1;
      }
    }
  }
  return related ? { parent, opaque } : null;
}
/** Keep the rule's real target/ancestor alternatives when its condition is
 * opaque. A toolbar's :is(span,.title) cannot become every article element.
 * Projected metadata and state predicates can disappear in a native mirror;
 * retain their owning compound, without using that condition as a scope. */
function opaqueRuleScope(selector: string, relation = false): string {
  return parts(selector, (char) => char === ",")
    .map((choice) => {
      if (choice === ",") return choice;
      const tokens = parts(choice.trim(), (char) => /[\s>+~]/u.test(char)).filter((token) => token.trim()),
        scope: string[] = [];
      for (const token of tokens) {
        if (relation && /^[+~]$/u.test(token)) {
          // An observing peer can start or stop matching after its state
          // changes. Retain the target's ancestry, not that peer's condition.
          scope.pop();
        } else scope.push(token);
      }
      return scope
        .map((token) => {
          if (/^[>+~]$/u.test(token)) return token;
          const value = compound(token),
            subject = (
              relation ? value.subject.replace(/\[(?:[^\]"']|"[^"]*"|'[^']*')*\]/gu, "") : value.subject
            )
              .replace(
                /\[\s*data-(?:shard\b|search-[\w-]*|window-[\w-]*|code-artifact\b|minimap-flow-id\b)(?:[^\]"']|"[^"]*"|'[^']*')*\]/giu,
                "",
              )
              .replace(/#airi-(?:shard|search)-\d+/giu, ""),
            alternatives = hostPseudos(value.pseudos).flatMap((pseudo) => {
              const match = /^:(is|where)\(([^]*)\)$/iu.exec(pseudo);
              return match ? [`:${match[1]}(${opaqueRuleScope(match[2], relation)})`] : [];
            });
          return (subject || (alternatives.length ? "" : "*")) + alternatives.join("");
        })
        .join(" ");
    })
    .join(" ");
}
function cssFacts(css: string): CssFacts {
  const sheet = new CSSStyleSheet(),
    facts: CssFacts = {
      identity: portableIndexCodec.digest(css),
      relations: [],
      opaque: [],
      opaqueRules: [],
      rootStylePredicates: [],
      rootStyleOpaque: false,
    };
  sheet.replaceSync(css);
  const visit = (rules: CSSRuleList, opaque = false, parentSelector?: string) => {
    for (const rule of rules) {
      let nestedSelector = parentSelector;
      if (rule instanceof CSSStyleRule) {
        const resolved = parentSelector
          ? rule.selectorText.includes("&")
            ? parts(rule.selectorText, (character) => character === "&")
                .map((part) => (part === "&" ? `:is(${parentSelector})` : part))
                .join("")
            : `:is(${parentSelector}) ${rule.selectorText}`
          : rule.selectorText;
        nestedSelector = resolved;
        // The screenshot wrapper translates its article using inline top.
        // Preserve any selector that can observe that actual final spelling.
        const declarations = rule.style.cssText;
        facts.rootStyleOpaque ||=
          /\battr\s*\(\s*style\b/iu.test(declarations) ||
          (declarations.includes("\\") && declarations.includes("("));
        for (const selector of parts(resolved, (char) => char === ",").filter((s) => s !== ",")) {
          facts.rootStyleOpaque ||= selector.includes("\\") || /\[\s*(?:\*|[\w-]+)?\|/u.test(selector);
          for (const match of selector.matchAll(/\[\s*style\b(?:[^\]"']|"[^"]*"|'[^']*')*\]/giu))
            facts.rootStylePredicates.push(match[0]);
          const tokens = parts(selector.trim(), (char) => /[\s>+~]/u.test(char)).filter((s) => s.trim()),
            projected =
              /data-(?:shard|search-|window-|code-artifact|minimap-flow-id)|#airi-(?:shard|search)-\d/iu.test(
                selector + rule.style.cssText,
              ),
            unexplained = opaque || projected || selector.includes("&") || selector.includes("\\");
          if (unexplained) {
            const scope = selector.includes("&")
                ? parentSelector
                  ? `:is(${parentSelector}), :is(${parentSelector}) *`
                  : "*"
                : opaqueRuleScope(selector),
              reason = opaque
                ? "conditional-rule"
                : projected
                  ? "projected-metadata"
                  : selector.includes("&")
                    ? "unresolved-nesting"
                    : "escaped-selector";
            facts.opaque.push(scope);
            facts.opaqueRules.push({ scope, selector: selector.trim(), reason });
            continue;
          }
          for (let at = 0; at < tokens.length; at++) {
            if (/^[>+~]$/u.test(tokens[at])) continue;
            const value = compound(tokens[at]),
              subject = opaqueRuleScope(tokens.slice(0, at + 1).join(" "), true),
              sibling = tokens[at + 1] === "+" || tokens[at + 1] === "~";
            for (const predicate of hostPseudos(value.pseudos)) {
              const condition = relationCondition(predicate);
              if (!condition) continue;
              if (condition.opaque) {
                facts.opaque.push(subject);
                facts.opaqueRules.push({
                  scope: subject,
                  selector: selector.trim(),
                  reason: "nested-relation",
                });
              } else if (/^:has\(/iu.test(predicate)) {
                const argument = /^:has\(\s*>\s*([^]*)\)$/iu.exec(predicate)?.[1],
                  direct = Boolean(
                    argument &&
                    parts(argument, (char) => /[\s>+~,]/u.test(char)).filter((s) => s.trim()).length === 1 &&
                    !argument.includes(":"),
                  );
                facts.relations.push({
                  subject,
                  selector: selector.trim(),
                  predicate,
                  direct,
                  parent: sibling || condition.parent,
                });
              } else if (/^:(?:empty|nth-|first-|last-|only-)/iu.test(predicate)) {
                facts.relations.push({
                  subject,
                  selector: selector.trim(),
                  direct: true,
                  parent: !/^:empty/iu.test(predicate),
                });
              } else {
                facts.relations.push({
                  subject,
                  predicate,
                  direct: false,
                  parent: sibling || condition.parent,
                  selector: selector.trim(),
                });
              }
            }
            // Sibling output can observe a disclosure attribute on its peer.
            // Pure static sibling selectors do not read descendant state.
            if (sibling && /\[|:not\(|:is\(|:where\(/u.test(tokens[at]))
              facts.relations.push({
                subject,
                selector: selector.trim(),
                direct: true,
                parent: true,
              });
          }
        }
      }
      if ("cssRules" in rule) {
        const name = rule.constructor.name,
          condition = "conditionText" in rule ? String(rule.conditionText) : "";
        // Inline-size queries retain their exact width dependency. Other
        // container/scope conditions need their own native result and miss.
        visit(
          rule.cssRules as CSSRuleList,
          opaque ||
            name === "CSSScopeRule" ||
            (name === "CSSContainerRule" &&
              !/^\s*\(?\s*(?:min-|max-)?(?:width|inline-size)\s*:\s*[\d.]+(?:px|em|rem)\s*\)?\s*$/u.test(
                condition,
              )),
          nestedSelector,
        );
      }
    }
  };
  visit(sheet.cssRules);
  facts.relations = [
    ...new Map(
      facts.relations.map((fact) => [
        JSON.stringify([fact.subject, fact.predicate, fact.direct, fact.parent]),
        fact,
      ]),
    ).values(),
  ];
  facts.opaque = [...new Set(facts.opaque)];
  facts.rootStylePredicates = [...new Set(facts.rootStylePredicates)];
  return facts;
}
function currentFacts(root: HTMLElement): CssFacts {
  const css = normalizeReadingCss(readingLiveCss()) + "\n" + CODE_PROJECTION_CSS;
  if (css !== previousCss || !previousFacts) {
    previousCss = css;
    previousFacts = cssFacts(css);
  }
  const local = [...root.querySelectorAll("style")].map((node) => node.textContent ?? "").join("\n");
  if (!local) return previousFacts;
  const extra = cssFacts(local);
  return {
    identity: portableIndexCodec.digest(JSON.stringify([previousFacts.identity, extra.identity])),
    relations: [...previousFacts.relations, ...extra.relations],
    opaque: [...previousFacts.opaque, ...extra.opaque],
    opaqueRules: [...previousFacts.opaqueRules, ...extra.opaqueRules],
    rootStylePredicates: [...previousFacts.rootStylePredicates, ...extra.rootStylePredicates],
    rootStyleOpaque: previousFacts.rootStyleOpaque || extra.rootStyleOpaque,
  };
}
const keyOf = (node: Element) => node.getAttribute("data-logical-node");
const zero = (value: string) => value === "0px" || value === "0" || value === "none";
const scrollAttachment = (value: string) => value.split(",").every((layer) => layer.trim() === "scroll");
/** Only browser-resolved, explicitly zero-alpha colors certify no shadow.
 * Unknown color spellings and every nonzero layer keep their paint dependency. */
function transparentShadowLayer(layer: string): boolean {
  const color = parts(layer.trim(), (char) => /\s/u.test(char)).find((token) =>
    /^(?:transparent$|rgba?\(|color\()/iu.test(token),
  );
  if (color === "transparent") return true;
  if (!color) return false;
  const body = color.slice(color.indexOf("(") + 1, -1),
    channels = parts(body, (char) => char === ",").filter((part) => part !== ","),
    slash = parts(body, (char) => char === "/"),
    alpha =
      /^rgba?\(/iu.test(color) && channels.length === 4
        ? channels[3]
        : slash.length === 3 && slash[1] === "/"
          ? slash[2]
          : "";
  return /^[+-]?(?:0+(?:\.0*)?|\.0+)%?$/u.test(alpha.trim());
}
function transparentShadow(value: string): boolean {
  return (
    value === "none" ||
    (value.trim() !== "" &&
      parts(value, (char) => char === ",").every((layer) => layer === "," || transparentShadowLayer(layer)))
  );
}
/** Display suppression and zero group opacity hide the entire real subtree.
 * Visibility alone cannot do that: a descendant may explicitly be visible. */
function nativePaintSuppression(root: HTMLElement) {
  const values = new WeakMap<HTMLElement, boolean>();
  const suppressed = (node: HTMLElement, style?: CSSStyleDeclaration): boolean => {
    const known = values.get(node);
    if (known !== undefined) return known;
    style ??= getComputedStyle(node);
    const parent = node.parentElement,
      hidden =
        style.display === "none" ||
        style.opacity === "0" ||
        (node !== root && !!parent && root.contains(parent) && suppressed(parent));
    values.set(node, hidden);
    return hidden;
  };
  return suppressed;
}
function flatPaint(style: CSSStyleDeclaration): boolean {
  return (
    style.backgroundImage === "none" &&
    transparentShadow(style.boxShadow) &&
    style.borderImageSource === "none" &&
    style.filter === "none" &&
    style.backdropFilter === "none" &&
    style.transform === "none" &&
    style.perspective === "none" &&
    style.clipPath === "none" &&
    style.maskImage === "none" &&
    style.mixBlendMode === "normal" &&
    style.opacity === "1" &&
    [style.borderTopStyle, style.borderBottomStyle, style.borderLeftStyle, style.borderRightStyle].every(
      (value) => value === "none" || value === "solid",
    ) &&
    [
      style.borderTopLeftRadius,
      style.borderTopRightRadius,
      style.borderBottomLeftRadius,
      style.borderBottomRightRadius,
    ].every(zero)
  );
}
function rectangle(style: CSSStyleDeclaration): boolean {
  return (
    (style.content === '""' || style.content === "''") &&
    style.position === "absolute" &&
    zero(style.top) &&
    zero(style.bottom) &&
    style.width.endsWith("px") &&
    scrollAttachment(style.backgroundAttachment) &&
    flatPaint(style) &&
    [style.borderTopWidth, style.borderBottomWidth, style.borderLeftWidth, style.borderRightWidth].every(
      zero,
    ) &&
    style.marginTop === "0px" &&
    style.marginBottom === "0px" &&
    style.paddingTop === "0px" &&
    style.paddingBottom === "0px"
  );
}
function styleIdentity(
  style: CSSStyleDeclaration,
  interior: boolean,
  root: boolean,
  diagnostic?: NativeStyleValues,
): string {
  const omitted = new Set(interior ? ["height", "block-size", "perspective-origin", "transform-origin"] : []);
  if (root) for (const name of ["top", "inset-block-start", "bottom", "inset-block-end"]) omitted.add(name);
  // The native sandbox is inert and normalizes resource URLs. Variables do
  // not paint independently: retain their resolved consumer properties and
  // the existing CSS/font/resource proof, not the variable's source spelling.
  for (const name of style)
    if (name.startsWith("--") || name === "pointer-events" || name === "interactivity") omitted.add(name);
  const values: [string, string][] = [...style].map((name) => [name, style.getPropertyValue(name)]);
  diagnostic?.push({ values, omitted });
  return portableIndexCodec.digest(JSON.stringify(values.filter(([name]) => !omitted.has(name))));
}
function rootStyleDifference(previous: NativePaintBox, current: NativePaintBox) {
  const before = diagnosticRootStyles.get(previous),
    after = diagnosticRootStyles.get(current);
  if (!before || !after) return undefined;
  const differences: Record<string, unknown>[] = [],
    counts = { paint: 0, variables: 0, interaction: 0, placement: 0 };
  for (let at = 0; at < 3; at++) {
    const left = new Map(before[at].values),
      right = new Map(after[at].values);
    for (const property of new Set([...left.keys(), ...right.keys()])) {
      const previous = left.get(property),
        current = right.get(property);
      if (previous === current) continue;
      if (property.startsWith("--")) {
        counts.variables++;
        continue;
      }
      if (property === "pointer-events" || property === "interactivity") {
        counts.interaction++;
        continue;
      }
      if (before[at].omitted.has(property) && after[at].omitted.has(property)) {
        counts.placement++;
        continue;
      }
      counts.paint++;
      if (differences.length < 12)
        differences.push({
          target: ["element", "::before", "::after"][at],
          property,
          previous: previous?.slice(0, 180),
          current: current?.slice(0, 180),
        });
    }
  }
  return { counts, differences };
}
function nativeBox(
  node: HTMLElement,
  root: HTMLElement,
  origin: number,
  opaque = false,
  diagnose = false,
): NativePaintBox {
  const style = getComputedStyle(node),
    before = getComputedStyle(node, "::before"),
    after = getComputedStyle(node, "::after"),
    pseudos = [before, after],
    interior =
      !opaque &&
      ["block", "flow-root"].includes(style.display) &&
      ["static", "relative"].includes(style.position) &&
      flatPaint(style) &&
      style.writingMode === "horizontal-tb" &&
      style.counterReset === "none" &&
      style.counterIncrement === "none" &&
      style.counterSet === "none" &&
      (style.containerType === "normal" || style.containerType === "inline-size") &&
      pseudos.every((pseudo) => ["none", "normal"].includes(pseudo.content) || rectangle(pseudo)),
    box = node.getBoundingClientRect(),
    diagnostic: NativeStyleValues | undefined = diagnose && node === root ? [] : undefined;
  const result: NativePaintBox = {
    key: keyOf(node)!,
    interior,
    edge: Math.max(1, parseFloat(style.borderTopWidth) || 0, parseFloat(style.borderBottomWidth) || 0),
    style: portableIndexCodec.digest(
      JSON.stringify([
        styleIdentity(style, interior, node === root, diagnostic),
        ...pseudos.map((pseudo) => styleIdentity(pseudo, interior && rectangle(pseudo), false, diagnostic)),
      ]),
    ),
    top: box.top - origin,
    bottom: box.bottom - origin,
    ...(!interior && diagnose
      ? {
          debug: {
            opaque,
            display: style.display,
            position: style.position,
            writingMode: style.writingMode,
            counters: [style.counterReset, style.counterIncrement, style.counterSet],
            containerType: style.containerType,
            flat: flatPaint(style),
            paint: !flatPaint(style)
              ? Object.fromEntries(
                  [
                    "backgroundImage",
                    "boxShadow",
                    "borderImageSource",
                    "filter",
                    "backdropFilter",
                    "transform",
                    "perspective",
                    "clipPath",
                    "maskImage",
                    "mixBlendMode",
                    "opacity",
                    "borderTopStyle",
                    "borderBottomStyle",
                    "borderLeftStyle",
                    "borderRightStyle",
                    "borderTopLeftRadius",
                    "borderTopRightRadius",
                    "borderBottomLeftRadius",
                    "borderBottomRightRadius",
                  ].map((name) => [name, style[name as keyof CSSStyleDeclaration]]),
                )
              : undefined,
            pseudos: pseudos.map((pseudo) => ({
              content: pseudo.content,
              rectangle: rectangle(pseudo),
              position: pseudo.position,
              top: pseudo.top,
              bottom: pseudo.bottom,
              width: pseudo.width,
              backgroundAttachment: pseudo.backgroundAttachment,
              flat: flatPaint(pseudo),
            })),
          },
        }
      : {}),
  };
  if (diagnostic) diagnosticRootStyles.set(result, diagnostic);
  return result;
}
/** Native shadows/filters belong to their real clipping owner, not the flow
 * interval of the glyph/card that emitted them. Unknown overflow keeps this
 * bounded native window indivisible; no guessed blur radius enters a proof. */
function* crossingNativePaintWork(
  owner: HTMLElement,
  suppressed: ReturnType<typeof nativePaintSuppression>,
): Generator<void, boolean> {
  const clips = (node: HTMLElement) => {
    const style = getComputedStyle(node);
    return (
      ["hidden", "clip", "scroll", "auto"].includes(style.overflowY) ||
      /(?:^|\s)(?:paint|strict|content)(?:\s|$)/u.test(style.contain)
    );
  };
  const contained = (start: HTMLElement | null) => {
    for (let parent = start; parent && owner.contains(parent); parent = parent.parentElement)
      if (clips(parent)) return true;
    return false;
  };
  const outward = (style: CSSStyleDeclaration) =>
    (style.boxShadow !== "none" &&
      parts(style.boxShadow, (char) => char === ",").some(
        (part) => part !== "," && !/\binset\b/u.test(part) && !transparentShadowLayer(part),
      )) ||
    style.textShadow !== "none" ||
    style.filter !== "none" ||
    (!["none", "hidden"].includes(style.outlineStyle) && !zero(style.outlineWidth));
  for (const node of [owner, ...owner.querySelectorAll<HTMLElement>("*")]) {
    yield;
    const style = getComputedStyle(node);
    if (suppressed(node, style) || !node.getClientRects().length || style.visibility !== "visible") continue;
    if (outward(style) && !contained(node.parentElement)) return true;
    for (const pseudo of ["::before", "::after"]) {
      const paint = getComputedStyle(node, pseudo);
      if (
        ["none", "normal"].includes(paint.content) ||
        paint.display === "none" ||
        paint.visibility !== "visible"
      )
        continue;
      if (
        (outward(paint) ||
          paint.transform !== "none" ||
          (paint.position === "absolute" && !rectangle(paint))) &&
        !contained(node)
      )
        return true;
    }
    if (["fixed", "sticky"].includes(style.position) && !contained(node.parentElement)) return true;
    if ((style.position === "absolute" || style.transform !== "none") && !contained(node.parentElement)) {
      const bounds = node.getBoundingClientRect(),
        box = owner.getBoundingClientRect();
      if (bounds.top < box.top || bounds.bottom > box.bottom) return true;
    }
  }
  return false;
}
function completeNativePaintWork<T>(work: Generator<void, T>): T {
  for (;;) {
    const step = work.next();
    if (step.done) return step.value;
  }
}
function crossingNativePaint(owner: HTMLElement, suppressed = nativePaintSuppression(owner)): boolean {
  return completeNativePaintWork(crossingNativePaintWork(owner, suppressed));
}
/** Overflow on an ancestor clips a child's shadow, unlike overflow on the
 * shadow's own box. Record that real clip; never estimate a blur's support. */
function* nativeOverflowClipWork(
  owner: HTMLElement,
  root: HTMLElement,
  suppressed: ReturnType<typeof nativePaintSuppression>,
): Generator<void, { top: number; bottom: number } | null> {
  for (const node of [owner, ...owner.querySelectorAll<HTMLElement>("*")]) {
    yield;
    if (!suppressed(node) && node.getClientRects().length && getComputedStyle(node).position === "fixed")
      return null;
  }
  let clip: HTMLElement | undefined;
  for (let parent = owner.parentElement; parent; parent = parent.parentElement) {
    yield;
    const style = getComputedStyle(parent);
    // An effect applied after the clip could expand or move its output again.
    if (style.filter !== "none" || style.transform !== "none" || style.perspective !== "none") return null;
    if (
      !clip &&
      (["hidden", "scroll", "auto"].includes(style.overflowY) ||
        (style.overflowY === "clip" && zero(style.overflowClipMargin)) ||
        /(?:^|\s)(?:paint|strict|content)(?:\s|$)/u.test(style.contain))
    )
      clip = parent;
    if (parent === root) break;
  }
  if (!clip) return null;
  for (const node of [owner, ...owner.querySelectorAll<HTMLElement>("*")]) {
    yield;
    if (suppressed(node) || !node.getClientRects().length) continue;
    const style = getComputedStyle(node);
    // Overflow between an absolute box and its external containing block
    // does not clip that box. The native containing-block owner must agree.
    if (style.position === "absolute" && (!node.offsetParent || !clip.contains(node.offsetParent)))
      return null;
    for (const pseudo of ["::before", "::after"]) {
      const paint = getComputedStyle(node, pseudo);
      if (["none", "normal"].includes(paint.content) || paint.position !== "absolute") continue;
      const containing = style.position !== "static" ? node : node.offsetParent;
      if (!containing || !clip.contains(containing)) return null;
    }
  }
  const box = clip.getBoundingClientRect();
  return { top: box.top, bottom: box.bottom };
}
function nativeOverflowClip(
  owner: HTMLElement,
  root: HTMLElement,
  suppressed = nativePaintSuppression(root),
): { top: number; bottom: number } | null {
  return completeNativePaintWork(nativeOverflowClipWork(owner, root, suppressed));
}
/** Capture only values, while the reader's actual native tree is still in its
 * sandbox. No detached getComputedStyle result can stand in for this receipt. */
export async function captureNativePaintEvidence(
  root: HTMLElement,
  paint: LogicalPaintInputs,
  signal: AbortSignal,
  report?: (value: Record<string, unknown>) => void,
): Promise<NativePaintEvidence> {
  const budget = createReaderTaskBudget(signal),
    inspectWork = async <T>(work: Generator<void, T>): Promise<T> => {
      for (;;) {
        const checkpoint = budget();
        if (checkpoint) await checkpoint;
        const step = work.next();
        if (step.done) return step.value;
      }
    };
  const facts = currentFacts(root),
    suppressed = nativePaintSuppression(root),
    elements = [root, ...root.querySelectorAll<HTMLElement>("[data-logical-node]")],
    keyed = new Map(elements.map((node) => [keyOf(node), node])),
    boxes = new Map<string, NativePaintBox>(),
    rows: NativePaintEvidence["rows"] = [],
    relations: NativePaintRelation[] = [],
    overflow: NativePaintEvidence["overflow"] = [],
    support: NativePaintEvidence["support"] = [],
    opaque = new Set<string>(),
    opaqueSelectors = report ? new Map<string, string[]>() : undefined,
    opaqueRelations = report ? new Map<string, Record<string, unknown>[]>() : undefined,
    origin = keyed.get(paint.origin.key)?.getBoundingClientRect().top;
  const rejected: Record<string, number> = {},
    examples: Record<string, unknown>[] = [],
    describe = (node: Element | null | undefined) =>
      node && {
        tag: node.localName,
        key: keyOf(node),
        classes: node.getAttribute("class")?.slice(0, 200),
        root: node === root,
      },
    reject = (row: LogicalPaintInputs["rows"][number], reason: string, detail?: Record<string, unknown>) => {
      if (!report) return;
      rejected[reason] = (rejected[reason] ?? 0) + 1;
      if (examples.length < 12 && examples.filter((sample) => sample.reason === reason).length < 2)
        examples.push({
          reason,
          key: row.key,
          from: row.from,
          to: row.to,
          height: row.height,
          model: row.node?.type,
          ...detail,
        });
    },
    publish = () =>
      report?.({
        range: paint.range,
        precision: paint.precision,
        sourceIdentity: !!paint.sourceIdentity,
        origin: paint.origin.key,
        originBound: origin !== undefined,
        root: describe(root),
        selected: paint.rows.length,
        support: paint.support.length,
        supportRows: support.slice(0, 4),
        modelsMissing: paint.rows.filter((row) => !row.node).length,
        nativeRows: rows.length,
        rootBox: boxes.get(keyOf(root)!),
        rejected,
        examples,
      });
  let crossingPaint = false;
  if (origin === undefined) {
    publish();
    return {
      css: facts.identity,
      range: paint.range,
      crossingPaint,
      support,
      overflow,
      boxes: [],
      rows,
      relations,
    };
  }
  for (const row of paint.support) {
    const checkpoint = budget();
    if (checkpoint) await checkpoint;
    const node = keyed.get(row.key);
    if (!node) {
      support.push({
        from: row.from,
        to: row.to,
        ...(row.nativeEmptyText ? { emptyText: true as const } : {}),
      });
      continue;
    }
    const style = getComputedStyle(node),
      box = node.getBoundingClientRect(),
      normalFlow =
        ["block", "flow-root", "grid", "flex"].includes(style.display) &&
        ["static", "relative"].includes(style.position) &&
        [style.top, style.bottom, style.left, style.right].every(
          (value) => value === "auto" || zero(value),
        ) &&
        style.cssFloat === "none" &&
        style.shapeOutside === "none" &&
        style.transform === "none" &&
        style.translate === "none" &&
        style.rotate === "none" &&
        style.scale === "none";
    support.push({
      from: row.from,
      to: row.to,
      top: box.top - origin,
      bottom: box.bottom - origin,
      normalFlow,
      ...(report
        ? {
            debug: {
              ...describe(node),
              display: style.display,
              position: style.position,
              offsets: [style.top, style.right, style.bottom, style.left],
              float: style.cssFloat,
              shapeOutside: style.shapeOutside,
              transform: style.transform,
              translate: style.translate,
              rotate: style.rotate,
              scale: style.scale,
              offsetParent: describe(node.offsetParent),
            },
          }
        : {}),
    });
  }
  for (const row of [...paint.rows, ...paint.support]) {
    const checkpoint = budget();
    if (checkpoint) await checkpoint;
    const node = keyed.get(row.key);
    if (!node || !row.height || !(await inspectWork(crossingNativePaintWork(node, suppressed)))) continue;
    crossingPaint = true;
    const clip = await inspectWork(nativeOverflowClipWork(node, root, suppressed));
    overflow.push({
      from: row.from,
      to: row.to,
      ...(clip ? { top: clip.top - origin, bottom: clip.bottom - origin } : {}),
    });
  }
  const nearest = (node: Element | null) => node?.closest<HTMLElement>("[data-logical-node]") ?? null;
  for (const selector of facts.opaque) {
    const checkpoint = budget();
    if (checkpoint) await checkpoint;
    let matches: Element[];
    try {
      matches = [...root.querySelectorAll(selector), ...(root.matches(selector) ? [root] : [])];
    } catch {
      matches = [root];
    }
    for (const node of matches) {
      const checkpoint = budget();
      if (checkpoint) await checkpoint;
      const owner = nearest(node);
      if (owner) {
        const key = keyOf(owner)!;
        opaque.add(key);
        if (opaqueSelectors) {
          const selectors = opaqueSelectors.get(key) ?? [];
          if (selectors.length < 3) selectors.push(selector);
          opaqueSelectors.set(key, selectors);
        }
      }
    }
  }
  for (const fact of facts.relations) {
    const checkpoint = budget();
    if (checkpoint) await checkpoint;
    let matches: Element[];
    try {
      matches = [...root.querySelectorAll(fact.subject), ...(root.matches(fact.subject) ? [root] : [])];
    } catch {
      matches = [root];
    }
    for (const node of matches) {
      const checkpoint = budget();
      if (checkpoint) await checkpoint;
      const owner = nearest(node),
        scope = nearest(fact.parent ? node.parentElement : node);
      if (!owner || !scope) {
        if (keyOf(root)) {
          const key = keyOf(root)!;
          opaque.add(key);
          if (opaqueRelations) {
            const values = opaqueRelations.get(key) ?? [];
            if (values.length < 4)
              values.push({
                reason: "missing-relation-scope",
                ...fact,
                node: describe(node),
                owner: describe(owner),
                scope: describe(scope),
              });
            opaqueRelations.set(key, values);
          }
        }
        continue;
      }
      let matches: boolean;
      try {
        matches = Boolean(fact.predicate && node.matches(fact.predicate));
      } catch {
        opaque.add(keyOf(scope)!);
        if (opaqueRelations) {
          const key = keyOf(scope)!,
            values = opaqueRelations.get(key) ?? [];
          if (values.length < 4) values.push({ reason: "invalid-predicate", ...fact, node: describe(node) });
          opaqueRelations.set(key, values);
        }
        continue;
      }
      relations.push({
        key: keyOf(owner)!,
        scope: keyOf(scope)!,
        predicate: node === owner ? fact.predicate : undefined,
        direct: fact.direct && node === owner,
        matches,
      });
    }
  }
  const inspect = (node: HTMLElement): NativePaintBox | null => {
    const key = keyOf(node);
    if (!key) return null;
    if (boxes.has(key)) return boxes.get(key)!;
    const value = nativeBox(node, root, origin, opaque.has(key), !!report);
    if (value.debug) {
      const selectors = opaqueSelectors?.get(key);
      value.debug.rules =
        selectors && facts.opaqueRules.filter((rule) => selectors.includes(rule.scope)).slice(0, 3);
      value.debug.relations = opaqueRelations?.get(key);
    }
    boxes.set(key, value);
    return value;
  };
  for (const row of paint.rows) {
    const checkpoint = budget();
    if (checkpoint) await checkpoint;
    const node = keyed.get(row.key);
    if (!node || !row.height) {
      reject(row, !node ? "missing-native" : "zero-height", { native: describe(node) });
      continue;
    }
    let usable = !opaque.has(row.key),
      rejection = usable ? undefined : "opaque-css",
      dependency: Record<string, unknown> | undefined;
    // A positioned descendant tied to an outer box is not an atomic local
    // paint owner even when the enclosing row keeps the same exterior height.
    for (const child of [node, ...node.querySelectorAll<HTMLElement>("*")]) {
      const checkpoint = budget();
      if (checkpoint) await checkpoint;
      const style = getComputedStyle(child);
      if (suppressed(child, style)) continue;
      if (
        style.position === "fixed" ||
        style.position === "sticky" ||
        !scrollAttachment(style.backgroundAttachment) ||
        (style.position === "absolute" && child.offsetParent && !node.contains(child.offsetParent))
      ) {
        usable = false;
        rejection ??= "external-position";
        if (report)
          dependency = {
            node: describe(child),
            position: style.position,
            backgroundAttachment: style.backgroundAttachment,
            offsetParent: describe(child.offsetParent),
          };
        break;
      }
    }
    if (!usable) {
      const selectors = opaqueSelectors?.get(row.key);
      reject(row, rejection!, {
        native: describe(node),
        dependency,
        selectors,
        rules: selectors && facts.opaqueRules.filter((rule) => selectors.includes(rule.scope)).slice(0, 3),
      });
      continue;
    }
    const chain: string[] = [];
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      const checkpoint = budget();
      if (checkpoint) await checkpoint;
      const box = inspect(parent);
      if (!box) {
        reject(row, "unkeyed-ancestor", { native: describe(node), ancestor: describe(parent) });
        usable = false;
        break;
      }
      chain.push(box.key);
      if (parent === root) break;
    }
    if (usable && chain.length) rows.push({ from: row.from, to: row.to, boxes: chain });
    else if (usable) reject(row, "empty-ancestor-chain", { native: describe(node) });
  }
  publish();
  return {
    css: facts.identity,
    range: paint.range,
    crossingPaint,
    support,
    overflow,
    boxes: [...boxes.values()],
    relations,
    rows,
  };
}

type PaintPosition = LogicalDocumentInterval & { first: number; end: number };
type PaintChange = PaintPosition & { key: string; parent: string | null };
/** Only addresses used by this native pixel owner's paint dependencies survive
 * capture. The source preparation and its DOM can then be released together. */
export type NativePaintMetadata = {
  positions: ReadonlyMap<string, PaintPosition & { parent: string | null }>;
  ordinals: ReadonlyMap<number, number>;
};

export async function prepareNativePaintMetadata(
  source: LogicalDocument,
  evidence: NativePaintEvidence,
  paint: LogicalPaintInputs,
  paths: LogicalDocumentPaths,
  signal: AbortSignal,
): Promise<NativePaintMetadata> {
  const keys = new Set([
      ...paint.rows.map((row) => row.key),
      ...paint.support.map((row) => row.key),
      ...evidence.boxes.map((box) => box.key),
      ...evidence.relations.flatMap((relation) => [relation.key, relation.scope]),
    ]),
    nodes = await Promise.all([...keys].map((key) => source.node(key, signal, paths))),
    ranges = await source.positionMany(nodes, signal, paths),
    points = new Set<number>(),
    ordinals = new Map<number, number>();
  for (const range of [...ranges, ...paint.rows, ...paint.support]) {
    points.add(range.from);
    if (range.to > range.from) points.add(range.to - 1);
  }
  await Promise.all(
    [...points].map(async (point) =>
      ordinals.set(
        point,
        point === source.manifest.flow!.count
          ? source.layout!.root.count
          : (await source.layout!.locate(point, signal)).ordinal,
      ),
    ),
  );
  signal.throwIfAborted();
  return {
    ordinals,
    positions: new Map(
      nodes.map((node, index) => {
        const range = ranges[index],
          first = ordinals.get(range.from)!;
        return [
          node.key,
          {
            from: range.from,
            to: range.to,
            parent: node.parent,
            first,
            end: range.to > range.from ? ordinals.get(range.to - 1)! + 1 : first,
          },
        ];
      }),
    ),
  };
}

/** Completed native windows already own their source addresses. Share these
 * bounded receipts across state comparisons in one projection; only a newly
 * changed owner outside those windows needs another source lookup. */
export function nativePaintPositions(
  source: LogicalDocument,
  metadata: Iterable<NativePaintMetadata>,
  signal: AbortSignal,
) {
  const positions = new Map<string, Promise<PaintPosition & { parent: string | null }>>(),
    ordinals = new Map<number, Promise<number>>();
  for (const receipt of metadata) {
    for (const [key, position] of receipt.positions) positions.set(key, Promise.resolve(position));
    for (const [point, ordinal] of receipt.ordinals) ordinals.set(point, Promise.resolve(ordinal));
  }
  const ordinal = (point: number) => {
      let pending = ordinals.get(point);
      if (!pending) {
        pending =
          point === source.manifest.flow!.count
            ? Promise.resolve(source.layout!.root.count)
            : source.layout!.locate(point, signal).then((row) => row.ordinal);
        ordinals.set(point, pending);
      }
      return pending;
    },
    position = (key: string) => {
      let pending = positions.get(key);
      if (!pending) {
        pending = (async () => {
          const node = await source.node(key, signal),
            range = await source.position(node, signal),
            first = await ordinal(range.from),
            end = range.to <= range.from ? first : (await ordinal(range.to - 1)) + 1;
          return { from: range.from, to: range.to, first, end, parent: node.parent };
        })();
        positions.set(key, pending);
      }
      return pending;
    };
  return { position, ordinal };
}

const overlaps = (left: LogicalDocumentInterval, right: LogicalDocumentInterval) =>
  left.from < right.to && left.to > right.from;

/** One reader transaction owns these bounded lookups. No native nodes or
 * source-wide state table survive its prepare/commit/release lifecycle. */
export async function prepareNativePaintDependencies(
  source: LogicalDocument,
  next: LogicalMapTransition,
  signal: AbortSignal,
  addresses: ReturnType<typeof nativePaintPositions>,
  report?: (phase: string, value: Record<string, unknown>) => void,
) {
  const changes: PaintChange[] = [],
    { position, ordinal } = addresses;
  const changedOwners = new Set<string>();
  for await (const change of next.stateChanges(signal)) {
    const owner = logicalMapStateOwner(change.key);
    if (!owner) {
      report?.("owner", { reason: "unrecognized-state-address", key: change.key });
      return null;
    }
    const key = /^[a-f0-9]{64}$/u.test(owner.owner)
      ? owner.owner
      : (await source.resolve(owner.owner, signal))?.key;
    if (!key) {
      report?.("owner", { reason: "missing-owner", key: change.key, owner: owner.owner });
      return null;
    }
    if (changedOwners.has(key)) continue;
    changedOwners.add(key);
    // The changed input receipt is an actual owner revision for this
    // transaction, even though it is not a deviation from authored user state.
    changes.push({ key, ...(await position(key)) });
  }
  const current = next.geometry.directory();
  let css = "";
  const crossing = new Map<string, { from: number; to: number } | null>(),
    changedRows = await Promise.all(
      changes.map(async (change) => ({
        change,
        row: await source.layout!.get(change.first, signal),
        top: await current.prefix(change.first, signal),
      })),
    );
  next.inspectNativePaint((root) => {
    css = currentFacts(root).identity;
    const suppressed = nativePaintSuppression(root);
    for (const { change, row, top } of changedRows) {
      const owner =
        keyOf(root) === change.key
          ? root
          : root.querySelector<HTMLElement>(`[data-logical-node="${change.key}"]`);
      if (!owner) {
        crossing.set(change.key, null);
        continue;
      }
      if (!crossingNativePaint(owner, suppressed)) continue;
      const clip = nativeOverflowClip(owner, root, suppressed),
        origin = root.querySelector<HTMLElement>(`[data-logical-node="${row.key}"]`);
      crossing.set(
        change.key,
        clip && origin
          ? {
              from: top + clip.top - origin.getBoundingClientRect().top,
              to: top + clip.bottom - origin.getBoundingClientRect().top,
            }
          : null,
      );
    }
  });
  report?.("owners", {
    changes: changes.slice(0, 4).map(({ key, from, to }) => ({ key, from, to, crossing: crossing.get(key) })),
    count: changes.length,
  });
  const authorize = async (
    evidence: NativePaintEvidence,
    previous: LogicalRange<{ key: string }>,
    origin: number,
  ) => {
    if (evidence.css !== css) {
      report?.("authorize", { reason: "css", range: evidence.range, previous: evidence.css, next: css });
      return [];
    }
    const touched = changes.some(
      (change) => overlaps(change, evidence.range) || evidence.support.some((row) => overlaps(change, row)),
    );
    if (
      touched &&
      (evidence.overflow.some((effect) => effect.top === undefined || effect.bottom === undefined) ||
        changes.some(
          (change) =>
            (overlaps(change, evidence.range) || evidence.support.some((row) => overlaps(change, row))) &&
            crossing.has(change.key) &&
            crossing.get(change.key) === null,
        ))
    ) {
      report?.("authorize", {
        reason: "unbounded-paint",
        range: evidence.range,
        previous: evidence.overflow.filter((effect) => effect.top === undefined).slice(0, 4),
        next: [...crossing]
          .filter(([, value]) => value === null)
          .slice(0, 4)
          .map(([key]) => key),
      });
      return [];
    }
    const oldOverflow = touched
        ? evidence.overflow.map((effect) => ({ from: origin + effect.top!, to: origin + effect.bottom! }))
        : [],
      newOverflow = [...crossing.values()].filter((value) => value !== null);
    // A normal-flow support row may move after an earlier row changes height.
    // Exclude its real paint at both positions; a moved boundary is not a new
    // appearance for all the selected content between those boundaries.
    for (const support of evidence.support) {
      if (
        !support.normalFlow ||
        support.top === undefined ||
        support.bottom === undefined ||
        support.to <= support.from
      )
        continue;
      const first = await ordinal(support.from),
        shift = (await current.prefix(first, signal)) - (await previous.prefix(first, signal)),
        from = origin + support.top,
        // A following support box is measured natively, but its advance can
        // still be an estimate because its next sibling was outside capture.
        // Its future height cannot invalidate preceding block-flow pixels.
        // Exclude everything after its actual leading edge; ancestor layout
        // and selector dependencies below still decide whether rows can move.
        to = support.from >= evidence.range.to ? Infinity : origin + support.bottom;
      oldOverflow.push({ from, to });
      newOverflow.push({ from: from + shift, to: to + shift });
    }
    const scopes = new Map<string, boolean>(),
      scopeDetails = report ? new Map<string, Record<string, unknown>>() : undefined,
      relations = new Map<NativePaintRelation, boolean>(),
      boxes = new Map(evidence.boxes.map((box) => [box.key, box])),
      allowed: { from: number; to: number }[] = [],
      rejected: Record<string, number> = {},
      examples: Record<string, unknown>[] = [],
      reject = (reason: string, detail?: Record<string, unknown>) => {
        if (!report) return;
        rejected[reason] = (rejected[reason] ?? 0) + 1;
        if (examples.length < 4) examples.push({ reason, ...detail });
      };
    for (const relation of evidence.relations) {
      const scope = await position(relation.scope),
        affected = changes.some((change) =>
          relation.direct
            ? relation.predicate
              ? change.parent === relation.key
              : change.parent === relation.scope || change.key === relation.key
            : overlaps(change, scope),
        );
      if (!affected) {
        relations.set(relation, true);
        continue;
      }
      let stable = false;
      if (relation.predicate)
        next.inspectNativePaint((root) => {
          const node =
            root.getAttribute("data-logical-node") === relation.key
              ? root
              : root.querySelector<HTMLElement>(`[data-logical-node="${relation.key}"]`);
          if (!node) return;
          // A missing branch is not evidence that :has is false. A direct-child
          // predicate only needs those children, not their discarded interiors.
          const closure =
            !relation.direct && relation.scope !== relation.key
              ? root.getAttribute("data-logical-node") === relation.scope
                ? root
                : root.querySelector<HTMLElement>(`[data-logical-node="${relation.scope}"]`)
              : node;
          const closed =
            closure &&
            (relation.direct
              ? ![...closure.children].some((child) => child.hasAttribute("data-logical-gap"))
              : !closure.querySelector("[data-logical-gap]"));
          if (!closed) return;
          try {
            stable = node.matches(relation.predicate!) === relation.matches;
          } catch {
            /* unsupported native selector */
          }
        });
      relations.set(relation, stable);
    }
    for (const row of evidence.rows) {
      signal.throwIfAborted();
      // An owner can change its pixels at identical height (pan/highlight).
      // Its unchanged neighbours still have their previous exact authority.
      if (changes.some((change) => overlaps(change, row))) {
        reject("changed-owner", { row: [row.from, row.to] });
        continue;
      }
      const first = await ordinal(row.from),
        end = (await ordinal(row.to - 1)) + 1,
        start = await previous.prefix(first, signal),
        finish = await previous.prefix(end, signal);
      let from = start,
        to = finish,
        valid = true;
      for (const key of row.boxes) {
        const box = boxes.get(key)!,
          scope = await position(key);
        let stable = scopes.get(key);
        if (stable === undefined) {
          stable = !changes.some((change) => change.key === key);
          if (stable && !box.interior)
            stable =
              !changes.some((change) => overlaps(change, scope)) &&
              (await current.extent(scope.first, scope.end, signal)) ===
                (await previous.extent(scope.first, scope.end, signal));
          if (stable && box.interior && changes.some((change) => overlaps(change, scope))) {
            // Inspect the already prepared transaction tree. Pure paint is
            // useful only while its actual inherited values and pseudo rule
            // remain the same; unknown/missing scopes retain no authority.
            stable = false;
            next.inspectNativePaint((root) => {
              const node =
                keyOf(root) === key ? root : root.querySelector<HTMLElement>(`[data-logical-node="${key}"]`);
              if (!node) {
                scopeDetails?.set(key, { reason: "missing-native" });
                return;
              }
              const value = nativeBox(node, root, 0, false, !!report);
              stable = value.interior && value.style === box.style;
              if (!stable)
                scopeDetails?.set(key, {
                  reason: value.interior ? "style" : "interior",
                  previousStyle: box.style,
                  currentStyle: value.style,
                  current: value.debug,
                  properties: rootStyleDifference(box, value),
                });
            });
          }
          scopes.set(key, stable);
        }
        if (
          !stable ||
          (!box.interior &&
            (await current.extent(Math.min(scope.first, first), Math.max(scope.first, first), signal)) !==
              (await previous.extent(Math.min(scope.first, first), Math.max(scope.first, first), signal)))
        ) {
          reject(!stable ? "ancestor-dependency" : "ancestor-placement", {
            key,
            interior: box.interior,
            detail: box.debug,
            comparison: scopeDetails?.get(key),
            row: [row.from, row.to],
          });
          valid = false;
          break;
        }
        if (box.interior) {
          // Solid backgrounds/vertical rules can translate only inside their
          // real native edges. Keep source samples at their original phase.
          from = Math.max(from, origin + box.top + box.edge);
          to = Math.min(to, origin + box.bottom - box.edge);
          const newStart = await current.prefix(first, signal),
            newEnd = await current.prefix(end, signal),
            parentStart = await current.prefix(scope.first, signal),
            parentEnd = await current.prefix(scope.end, signal);
          from = Math.max(from, start + Math.max(0, parentStart + box.edge - newStart));
          to = Math.min(to, finish - Math.max(0, newEnd - (parentEnd - box.edge)));
        }
      }
      if (!valid || to <= from) {
        if (valid) reject("ancestor-interior-empty", { row: [row.from, row.to], from, to });
        continue;
      }
      for (const relation of evidence.relations) {
        if (relations.get(relation)) continue;
        if (overlaps(row, await position(relation.scope))) {
          reject("css-relation", {
            scope: relation.scope,
            predicate: relation.predicate,
            row: [row.from, row.to],
          });
          valid = false;
          break;
        }
      }
      if (!valid) continue;
      const shift = (await current.prefix(first, signal)) - start;
      let pieces = [{ from, to }];
      for (const excluded of [
        ...oldOverflow,
        ...newOverflow.map((effect) => ({ from: effect.from - shift, to: effect.to - shift })),
      ])
        pieces = pieces.flatMap((piece) => {
          if (!overlaps(piece, excluded)) return [piece];
          return [
            ...(piece.from < excluded.from ? [{ from: piece.from, to: excluded.from }] : []),
            ...(piece.to > excluded.to ? [{ from: excluded.to, to: piece.to }] : []),
          ];
        });
      for (const piece of pieces) {
        const last = allowed.at(-1);
        if (last && piece.from <= last.to) last.to = Math.max(last.to, piece.to);
        else allowed.push(piece);
      }
      if (!pieces.length) reject("paint-exclusion", { row: [row.from, row.to] });
    }
    report?.("authorize", {
      reason: allowed.length ? "partial" : "empty",
      range: evidence.range,
      rows: evidence.rows.length,
      rejected,
      examples,
      segments: allowed.length,
      first: allowed.slice(0, 4),
    });
    return allowed;
  };
  return Object.assign(authorize, {
    unchanged() {
      let current = "";
      next.inspectNativePaint((root) => {
        current = currentFacts(root).identity;
      });
      return current === css;
    },
  });
}

/** Capture a pixel identity while the ordinary reader still owns the attached
 * native tree. The returned function owns values only; the actual crop height
 * arrives with the finished fragment. Raw markup remains the screenshot input.
 * Unlike a same-source state transition, a source edit can change static sibling
 * selectors too, so every retained native element and pseudo style participates. */
export function captureLocalNativePaintIdentity(
  root: HTMLElement,
  paint: LogicalPaintInputs,
): ((height: number) => string | null) | null {
  if (!paint.sourceIdentity || !paint.precision.localExact || !paint.rows.length) return null;
  const keyed = new Map(
      [root, ...root.querySelectorAll<HTMLElement>("[data-logical-node]")].map((node) => [keyOf(node), node]),
    ),
    origin = keyed.get(paint.origin.key);
  if (!origin) return null;
  const anchor = origin.getBoundingClientRect(),
    selected = [...paint.rows, ...paint.support],
    roots: HTMLElement[] = [];
  const facts = currentFacts(root);
  if (facts.rootStyleOpaque) return null;
  // These scopes can change cascade when preview metadata or IDs are
  // projected. A pre-projection computed style cannot certify the later
  // cascade, even when it currently covers a structural selector's result.
  for (const subject of facts.opaque) {
    try {
      if (root.matches(subject) || root.querySelector(subject)) return null;
    } catch {
      // An unlocatable native selector supplies no local paint authority.
      return null;
    }
  }
  if (facts.rootStylePredicates.length) {
    const projected = root.cloneNode(false) as HTMLElement;
    projected.style.position = "relative";
    projected.style.top = -(anchor.top - root.getBoundingClientRect().top) + "px";
    projected.style.width = "100%";
    projected.style.margin = "0";
    if (
      facts.rootStylePredicates.some((predicate) => root.matches(predicate) !== projected.matches(predicate))
    )
      return null;
  }
  for (const row of selected) {
    if (!row.node) return null;
    if (!row.height) continue;
    const node = keyed.get(row.key);
    if (!node) return null;
    if (!roots.includes(node)) roots.push(node);
  }
  const forest = roots.filter((node) => !roots.some((parent) => parent !== node && parent.contains(node))),
    owned = new Set<Element>(),
    ancestors = new Set<HTMLElement>();
  for (const node of forest) {
    owned.add(node);
    for (const child of node.querySelectorAll("*")) owned.add(child);
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      ancestors.add(parent);
      if (parent === root) break;
    }
  }
  if (!ancestors.has(root) || crossingNativePaint(root)) return null;
  // This is coverage of the real paint tree, including support and whitespace
  // between rows. A logical row receipt alone cannot authorize omitted paint.
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  for (let node: Node | null = root; node; node = walk.nextNode()) {
    const element = node instanceof Element ? node : node.parentElement;
    if (!element) return null;
    if (owned.has(element)) continue;
    if (node.nodeType === Node.TEXT_NODE) {
      if (node.textContent?.trim()) return null;
      continue;
    }
    if (ancestors.has(element as HTMLElement)) continue;
    if (
      !element.hasAttribute("data-logical-gap") ||
      element.childNodes.length ||
      getComputedStyle(element).visibility !== "hidden"
    )
      return null;
  }
  const bounds = (node: Element) => {
      const box = node.getBoundingClientRect();
      return [box.left - anchor.left, box.top - anchor.top, box.width, box.height];
    },
    attributes = (node: Element, includeStyle = true) =>
      [...node.attributes]
        .filter(({ name }) => includeStyle || name !== "style")
        .map(({ name, value }) => [name, value]),
    generatedText =
      /^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')(?:\s+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'))*$/u,
    pseudos = ["::before", "::after", "::marker", "::first-letter", "::first-line", "::placeholder"];
  const style = (node: Element, pseudo?: string) => {
    const value = getComputedStyle(node, pseudo);
    if (
      ((pseudo === "::before" || pseudo === "::after") && ["none", "normal"].includes(value.content)) ||
      (pseudo === "::marker" && getComputedStyle(node).display !== "list-item") ||
      (pseudo === "::placeholder" && !node.hasAttribute("placeholder"))
    )
      return [];
    if (!["none", "normal", ""].includes(value.content) && !generatedText.test(value.content)) return null;
    if (
      [value.counterReset, value.counterIncrement, value.counterSet].some(
        (value) => value && value !== "none",
      ) ||
      ["fixed", "sticky"].includes(value.position) ||
      (value.backgroundAttachment && !scrollAttachment(value.backgroundAttachment)) ||
      (value.display === "list-item" && (value.listStyleType !== "none" || value.listStyleImage !== "none"))
    )
      return null;
    if (
      !pseudo &&
      value.position === "absolute" &&
      node instanceof HTMLElement &&
      (!node.offsetParent || !root.contains(node.offsetParent))
    )
      return null;
    return [...value].map((name) => [name, value.getPropertyValue(name)]);
  };
  const native: unknown[] = [];
  for (const node of owned) {
    // Native media/shadow painting is not represented by an outerHTML clone.
    // Its current raw-scene path remains the owner until its renderer supplies
    // an equivalent complete paint input.
    if (node.shadowRoot || /^(?:canvas|iframe|video|audio|object|embed)$/u.test(node.localName)) return null;
    const styles = [style(node), ...pseudos.map((pseudo) => style(node, pseudo))];
    if (styles.some((value) => value === null)) return null;
    const control = node as HTMLInputElement;
    native.push([
      node.localName,
      node.namespaceURI,
      attributes(node),
      bounds(node),
      portableIndexCodec.digest(JSON.stringify(styles)),
      node.scrollLeft,
      node.scrollTop,
      "value" in control ? control.value : null,
      "checked" in control ? control.checked : null,
      node instanceof HTMLSelectElement ? node.selectedIndex : null,
      node instanceof HTMLImageElement ? [node.currentSrc, node.naturalWidth, node.naturalHeight] : null,
    ]);
  }
  const shells: {
    key: string | null;
    attributes: string[][];
    bounds: number[];
    box: NativePaintBox;
    styles: string[][][];
  }[] = [];
  for (const node of ancestors) {
    const box = nativeBox(node, root, anchor.top),
      styles = [style(node), ...pseudos.map((pseudo) => style(node, pseudo))];
    if (!box.interior || styles.some((value) => value === null)) return null;
    shells.push({
      key: keyOf(node),
      attributes: attributes(node, false),
      bounds: bounds(node),
      box,
      styles: styles as string[][][],
    });
  }
  const source = portableIndexCodec.digest(
    JSON.stringify([
      paint.sourceIdentity,
      selected.map(({ key, top, height, node }) => [key, top, height, node]),
      forest.map((node) => node.outerHTML),
      native,
    ]),
  );
  // Complete native values above also bind conditional descendants when a
  // preceding sibling edit changes a selector without touching their source.
  // Only a flat ancestor's interior can forget its distant vertical extent.
  return (height) => {
    if (!Number.isFinite(height) || height <= 0) return null;
    const context = shells.map(({ key, attributes, bounds, box, styles }) => {
      const interior = box.top + box.edge <= 0 && box.bottom - box.edge >= height,
        omitted = new Set(
          interior
            ? [
                "height",
                "block-size",
                "perspective-origin",
                "transform-origin",
                "top",
                "inset-block-start",
                "bottom",
                "inset-block-end",
              ]
            : [],
        );
      return [
        key,
        attributes,
        interior ? [bounds[0], bounds[2]] : bounds,
        styles.map((values, index) => (index > 2 ? values : values.filter(([name]) => !omitted.has(name)))),
      ];
    });
    return portableIndexCodec.digest(JSON.stringify(["native-local-paint/1", source, height, context]));
  };
}
