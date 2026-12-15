/** Only a raster camera can omit closed Context interiors. Public native
 * fragments retain their complete DOM for reader folds and later reflow. */
import { parseFragment } from "parse5";
import postcss from "postcss";
import selectorParser from "postcss-selector-parser";
import { compile } from "css-select";

const attr = (node, name) => node.attrs?.find((row) => row.name === name)?.value;
const children = (node) => node.childNodes ?? [];
const elements = (nodes) => {
  const result = [],
    pending = [...nodes].reverse();
  while (pending.length) {
    const node = pending.pop();
    if (node.tagName) result.push(node);
    pending.push(...children(node).toReversed());
  }
  return result;
};
const exists = (test, nodes) => {
  const pending = [...nodes];
  while (pending.length) {
    const node = pending.pop();
    if (node.tagName && test(node)) return true;
    pending.push(...children(node));
  }
  return false;
};
const adapter = {
  // Camera IDs all receive minimap-<serial>-<origin>. Ordinary ID tests
  // are false; queries naming that private shape are classified unknown.
  isTag: (node) => !!node.tagName,
  getAttributeValue: (node, name) => (name === "id" ? undefined : attr(node, name)),
  hasAttrib: (node, name) => attr(node, name) !== undefined,
  getName: (node) => node.tagName,
  getParent: (node) => node.parentNode ?? null,
  getChildren: children,
  getSiblings: (node) => (node.parentNode ? children(node.parentNode) : [node]),
  existsOne: exists,
  getText: (node) =>
    node.nodeName === "#text"
      ? node.value
      : children(node)
          .map((child) => adapter.getText(child))
          .join(""),
  findAll: (test, nodes) => elements(nodes).filter(test),
  findOne: (test, nodes) => elements(nodes).find(test) ?? null,
  removeSubsets: (nodes) =>
    nodes.filter(
      (node) =>
        !nodes.some((other) => {
          for (let parent = node.parentNode; parent; parent = parent.parentNode)
            if (parent === other) return true;
          return false;
        }),
    ),
};
// Native fragments have an inert outer owner: no descendant can acquire
// focus, including the newer focus states not implemented by css-select.
const options = {
  adapter,
  xmlMode: false,
  cacheResults: false,
  pseudos: { focus: () => false, "focus-within": () => false, "focus-visible": () => false },
};
const predicate = (selector) => compile(selector, options);
const rewrittenAttributes = new Set([
  "id",
  "href",
  "xlink:href",
  "for",
  "aria-controls",
  "aria-labelledby",
  "aria-describedby",
  "aria-owns",
  "aria-activedescendant",
  "headers",
  "begin",
  "end",
  "data-minimap-shard-address",
]);
const contextualAttribute = (node) =>
  (node.type === "id" && /^minimap-\d+-/u.test(node.value)) ||
  node.attribute?.toLowerCase() === "style" ||
  (rewrittenAttributes.has(node.attribute?.toLowerCase()) && !!node.operator);
const decodedReference = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};
function broadCompound(nodes) {
  const values = [];
  for (const current of nodes) {
    if (
      ["tag", "universal", "class"].includes(current.type) ||
      (["id", "attribute"].includes(current.type) && !contextualAttribute(current))
    )
      values.push(current.toString());
    else if (current.type === "pseudo" && [":is", ":where"].includes(current.value.toLowerCase())) {
      values.push(
        ":is(" +
          current.nodes
            .map((branch) => {
              let from = branch.nodes.length;
              while (from > 0 && branch.nodes[from - 1].type !== "combinator") from--;
              return broadCompound(branch.nodes.slice(from));
            })
            .join(",") +
          ")",
      );
    }
  }
  return values.join("") || "*";
}
function compileQuery(selector, filter = "*", uncertain = false) {
  const broad = predicate(filter);
  try {
    return uncertain ? { broad, unknown: true } : { test: predicate(selector), broad };
  } catch {
    return { broad, unknown: true };
  }
}
function analyze(css) {
  const display = [],
    relations = new Map(),
    references = new Set();
  let reason;
  try {
    const root = postcss.parse(css);
    root.walkAtRules((rule) => {
      if (
        rule.name.includes("\\") ||
        ["import", "scope", "namespace", "custom-selector"].includes(rule.name.toLowerCase())
      )
        reason ??= "external-css-context";
    });
    root.walkDecls((decl) => {
      for (const match of decl.value.matchAll(/url\(\s*["']?[^)'"\s]*#([^)'"\s]+)["']?\s*\)/giu))
        references.add(decodedReference(match[1]));
      if (decl.value.includes("\\") && decl.value.includes("(")) reason ??= "escaped-resource-reference";
    });
    root.walkRules((rule) => {
      if (rule.parent?.type === "atrule" && /keyframes$/iu.test(rule.parent.name)) return;
      const changesDisplay = (rule.nodes ?? []).some(
        (node) =>
          node.type === "decl" &&
          (/\\/u.test(node.prop) ||
            (["display", "all"].includes(node.prop.toLowerCase()) &&
              node.value.trim().toLowerCase() !== "none")),
      );
      selectorParser((tree) => {
        for (const branch of tree.nodes) {
          if (branch.toString().includes("&") || branch.toString().includes("\\")) {
            reason ??= "unsupported-css-selector";
            continue;
          }
          let pseudoElement = false;
          branch.walkPseudos((node) => {
            if (
              node.value.startsWith("::") ||
              [":before", ":after", ":first-letter", ":first-line"].includes(node.value)
            )
              pseudoElement = true;
          });
          let contextual = false,
            rank = false,
            sibling = false,
            relational = false;
          branch.walk((node) => {
            if (contextualAttribute(node)) contextual = true;
          });
          branch.walkCombinators((node) => {
            if (["+", "~"].includes(node.value.trim())) sibling = true;
          });
          branch.walkPseudos((node) => {
            if (/^:(?:nth-|first-|last-|only-)/u.test(node.value)) rank = true;
            if (node.value.toLowerCase() === ":has") relational = true;
          });
          if (changesDisplay && !pseudoElement) {
            const nodes = [];
            for (let i = branch.nodes.length - 1; i >= 0 && branch.nodes[i].type !== "combinator"; i--)
              nodes.unshift(branch.nodes[i]);
            display.push(
              compileQuery(
                branch.toString(),
                broadCompound(nodes),
                contextual || rank || sibling || relational,
              ),
            );
          }
          branch.walkPseudos((node) => {
            if (node.value.toLowerCase() !== ":has") return;
            let direct = node;
            while (direct.parent !== branch) direct = direct.parent;
            const at = branch.index(direct);
            let from = at,
              to = at + 1;
            while (from > 0 && branch.nodes[from - 1].type !== "combinator") from--;
            while (to < branch.nodes.length && branch.nodes[to].type !== "combinator") to++;
            const nodes = branch.nodes
                .slice(from, to)
                .filter(
                  (value) =>
                    value.type !== "pseudo" ||
                    !/^::|^:(?:before|after|first-letter|first-line)$/iu.test(value.value),
                ),
              compound = nodes.map((value) => value.toString()).join("") || "*";
            if (!relations.has(compound)) {
              const selected = selectorParser().astSync(compound);
              let uncertain = false,
                sibling = false;
              const individual = [];
              selected.walk((value) => {
                if (contextualAttribute(value)) uncertain = true;
              });
              selected.walkCombinators((value) => {
                if (["+", "~"].includes(value.value.trim())) sibling = true;
              });
              selected.walkPseudos((value) => {
                if (value.value.toLowerCase() === ":has") individual.push(compileQuery(value.toString()));
              });
              relations.set(compound, {
                ...compileQuery(compound, broadCompound(nodes), uncertain),
                sibling,
                individual,
              });
            }
          });
        }
      }).processSync(rule.selector);
    });
  } catch {
    reason ??= "unsupported-css-analysis";
  }
  return {
    display,
    relations: [...relations.values()],
    references,
    reason,
    readsFocus: /:focus(?:-within|-visible)?\b/iu.test(css),
  };
}
const node = (tagName, attrs = []) => ({
  nodeName: tagName,
  tagName,
  attrs: attrs.map(([name, value]) => ({ name, value })),
  childNodes: [],
});
const append = (parent, child) => {
  parent.childNodes.push(child);
  child.parentNode = parent;
};
const sideEffectTags = new Set([
  "style",
  "link",
  "input",
  "select",
  "textarea",
  "option",
  "optgroup",
  "fieldset",
  "form",
  "object",
  "embed",
  "iframe",
  "base",
  "meta",
  "map",
  "area",
]);
const localReference = () => /url\(\s*["']?[^)'"\s]*#([^)'"\s]+)["']?\s*\)/giu;

export function createNativeMinimapPaintProjector(context) {
  const began = performance.now(),
    plan = analyze(context.css),
    metrics = {
      candidateFragments: 0,
      projectedFragments: 0,
      closedBodies: 0,
      removedCharacters: 0,
      cssAnalysisMs: 0,
      projectionMs: 0,
      fallbacks: {},
    };
  metrics.cssAnalysisMs = performance.now() - began;
  const fallback = (reason) => {
    metrics.fallbacks[reason] = (metrics.fallbacks[reason] ?? 0) + 1;
  };
  return {
    metrics,
    project(fragment) {
      if (!fragment.markup.includes("ctx-body") || !fragment.markup.includes("hidden")) return fragment;
      const started = performance.now();
      metrics.candidateFragments++;
      try {
        if (plan.reason) {
          fallback(plan.reason);
          return fragment;
        }
        const tree = parseFragment(fragment.markup, { sourceCodeLocationInfo: true }),
          html = node("html", context.html),
          body = node("body", context.body),
          plane = node("div"),
          document = { nodeName: "#document", childNodes: [] };
        append(document, html);
        append(html, body);
        append(body, plane);
        for (const child of tree.childNodes) append(plane, child);
        const all = elements([html]),
          candidates = [],
          suppressed = new Set(),
          ancestors = new Set(),
          removed = new Set();
        // Atlas namespaceMirror adds an origin attribute to generated IDs too.
        // Its changing private ID/reference values remain unknown to selectors.
        for (const current of all)
          if (attr(current, "id") !== undefined && attr(current, "data-minimap-origin-id") === undefined)
            current.attrs.push({ name: "data-minimap-origin-id", value: attr(current, "id") });
        if (
          plan.readsFocus &&
          !children(plane).some((value) => value.tagName && attr(value, "inert") !== undefined)
        ) {
          fallback("non-inert-paint-input");
          return fragment;
        }
        if (all.some((value) => ["style", "link"].includes(value.tagName) || value.tagName.includes("-"))) {
          fallback("fragment-local-css-or-component");
          return fragment;
        }
        for (const current of all) {
          if (suppressed.has(current.parentNode)) {
            suppressed.add(current);
            continue;
          }
          if (
            (current.namespaceURI && current.namespaceURI !== "http://www.w3.org/1999/xhtml") ||
            !(attr(current, "class") ?? "").split(/\s+/u).includes("ctx-body") ||
            attr(current, "hidden") === undefined ||
            attr(current, "hidden").toLowerCase() === "until-found"
          )
            continue;
          const location = current.sourceCodeLocation;
          if (
            !location?.startTag ||
            !location.endTag ||
            location.startTag.endOffset >= location.endTag.startOffset
          )
            continue;
          const inside = elements(children(current));
          let unsafe;
          if (
            inside.some(
              (value) =>
                sideEffectTags.has(value.tagName) ||
                value.tagName.includes("-") ||
                (value.tagName === "script" && attr(value, "type") !== "application/json"),
            )
          )
            unsafe = "hidden-active-content";
          for (let parent = current; parent && !unsafe; parent = parent.parentNode) {
            if (attr(parent, "dir")?.toLowerCase() === "auto" || parent.tagName === "bdi")
              unsafe = "automatic-direction";
          }
          try {
            if (plan.display.some((query) => query.broad(current) && (query.unknown || query.test(current))))
              unsafe ??= "possibly-visible-closed-context";
            const inline = attr(current, "style");
            if (inline)
              postcss.parse("x{" + inline + "}").walkDecls((decl) => {
                if (
                  /\\/u.test(decl.prop) ||
                  (["display", "all"].includes(decl.prop.toLowerCase()) &&
                    decl.value.trim().toLowerCase() !== "none") ||
                  (/^(?:animation|transition)(?:-|$)/iu.test(decl.prop) &&
                    decl.important &&
                    decl.value.trim().toLowerCase() !== "none")
                )
                  unsafe ??= "inline-visible-closed-context";
              });
          } catch {
            unsafe ??= "unsupported-display-selector";
          }
          if (unsafe) {
            fallback(unsafe);
            continue;
          }
          candidates.push({
            current,
            location,
            sentinel: children(current).some(
              (child) => child.tagName || (child.nodeName === "#text" && child.value.length),
            )
              ? " "
              : "",
          });
          suppressed.add(current);
          for (const child of inside) removed.add(child);
          for (let parent = current; parent; parent = parent.parentNode)
            if (parent.tagName) ancestors.add(parent);
        }
        if (!candidates.length) return fragment;
        const removedIds = new Set(
          [...removed].flatMap((value) =>
            [attr(value, "id"), attr(value, "data-minimap-origin-id")].filter(Boolean),
          ),
        );
        if ([...removedIds].some((id) => plan.references.has(id))) {
          fallback("external-hidden-resource");
          return fragment;
        }
        for (const current of all)
          if (!removed.has(current))
            for (const entry of current.attrs ?? []) {
              if (entry.value.includes("\\") && entry.value.includes("(")) {
                fallback("escaped-hidden-resource");
                return fragment;
              }
              for (const match of entry.value.matchAll(localReference()))
                if (removedIds.has(decodedReference(match[1]))) {
                  fallback("external-hidden-resource");
                  return fragment;
                }
              if (
                ["href", "xlink:href"].includes(entry.name) &&
                removedIds.has(decodedReference(entry.value.slice(entry.value.lastIndexOf("#") + 1)))
              ) {
                fallback("external-hidden-resource");
                return fragment;
              }
              if (
                ["begin", "end"].includes(entry.name) &&
                [...entry.value.matchAll(/(?:^|;)\s*([^.;]+)\./gu)].some((match) => removedIds.has(match[1]))
              ) {
                fallback("external-hidden-resource");
                return fragment;
              }
            }
        const observations = [],
          retained = all.filter((value) => !removed.has(value)),
          outer = new Set([html, body, plane, ...children(plane).filter((value) => value.tagName)]);
        for (const query of plan.relations) {
          // Sibling-relative predicates can observe a removed descendant from a
          // retained sibling. Cross-fragment camera siblings are not this DTO's
          // authority, so such predicates on its outer host retain the old markup.
          if (query.sibling && [...outer].some((value) => query.broad(value))) {
            fallback("cross-fragment-relational-selector");
            return fragment;
          }
          for (const target of query.sibling ? retained : ancestors)
            if (query.broad(target)) {
              const checks = outer.has(target) ? query.individual : [query];
              if (query.unknown || checks.some((check) => check.unknown)) {
                fallback("unsupported-relational-selector");
                return fragment;
              }
              try {
                for (const check of checks) observations.push([target, check.test, check.test(target)]);
              } catch {
                fallback("unsupported-relational-selector");
                return fragment;
              }
            }
        }
        // Only children disappear. Preserve CSS :empty's actual old truth without
        // introducing an element or changing a retained sibling's ordinal.
        for (const row of candidates)
          row.current.childNodes = row.sentinel
            ? [{ nodeName: "#text", value: row.sentinel, parentNode: row.current }]
            : [];
        for (const [target, test, before] of observations)
          if (test(target) !== before) {
            fallback("observed-hidden-descendant");
            return fragment;
          }
        const cuts = candidates
            .map(({ location, sentinel }) => ({
              from: location.startTag.endOffset,
              to: location.endTag.startOffset,
              sentinel,
            }))
            .sort((a, b) => a.from - b.from),
          parts = [];
        let cursor = 0,
          removedCharacters = 0;
        for (const cut of cuts) {
          parts.push(fragment.markup.slice(cursor, cut.from), cut.sentinel);
          removedCharacters += cut.to - cut.from - cut.sentinel.length;
          cursor = cut.to;
        }
        parts.push(fragment.markup.slice(cursor));
        metrics.projectedFragments++;
        metrics.closedBodies += cuts.length;
        metrics.removedCharacters += removedCharacters;
        return { ...fragment, markup: parts.join("") };
      } catch {
        fallback("unsupported-paint-projection");
        return fragment;
      } finally {
        metrics.projectionMs += performance.now() - started;
      }
    },
  };
}
