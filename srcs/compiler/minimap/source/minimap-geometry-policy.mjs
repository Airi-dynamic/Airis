/** Fallback-only eligibility for an exact local BCR coordinate measurement. */
import { parse } from "parse5";
import postcss from "postcss";
import selectorParser from "postcss-selector-parser";
import { createMinimapCssAnalysisCache } from "./minimap-css-analysis-cache.mjs";
const policies = createMinimapCssAnalysisCache();
const dynamic = new Set([
  ":hover",
  ":active",
  ":focus",
  ":focus-visible",
  ":focus-within",
  ":target",
  ":target-within",
]);
const staticPseudos = new Set([
  ":is",
  ":where",
  ":not",
  ":has",
  ":nth-child",
  ":nth-last-child",
  ":first-child",
  ":last-child",
  ":only-child",
  ":nth-of-type",
  ":nth-last-of-type",
  ":first-of-type",
  ":last-of-type",
  ":only-of-type",
  ":empty",
  ":root",
  ":scope",
  ":enabled",
  ":disabled",
  ":checked",
  ":indeterminate",
  ":default",
  ":required",
  ":optional",
  ":valid",
  ":invalid",
  ":in-range",
  ":out-of-range",
  ":read-only",
  ":read-write",
  ":placeholder-shown",
  ":autofill",
  ":link",
  ":any-link",
  ":visited",
  ":lang",
  ":dir",
  ":defined",
  ":open",
  ":modal",
  ":popover-open",
  ":fullscreen",
  ":host",
  ":host-context",
  ":-webkit-any",
  ":-moz-any",
]);
const elements = new Set([
  ":before",
  ":after",
  ":first-line",
  ":first-letter",
  "::before",
  "::after",
  "::marker",
  "::first-line",
  "::first-letter",
  "::selection",
  "::-moz-selection",
  "::placeholder",
  "::-webkit-input-placeholder",
  "::-moz-placeholder",
  "::-ms-input-placeholder",
  "::file-selector-button",
  "::-webkit-file-upload-button",
  "::-webkit-search-decoration",
  "::-webkit-search-cancel-button",
  "::-webkit-search-results-button",
  "::-webkit-search-results-decoration",
  "::-webkit-inner-spin-button",
  "::-webkit-outer-spin-button",
  "::-webkit-calendar-picker-indicator",
  "::-ms-clear",
  "::-ms-reveal",
  "::-webkit-scrollbar",
  "::-webkit-scrollbar-thumb",
  "::-webkit-scrollbar-track",
  "::-webkit-scrollbar-track-piece",
  "::-webkit-scrollbar-button",
  "::-webkit-scrollbar-corner",
  "::-webkit-resizer",
  "::highlight",
  "::-webkit-details-marker",
  "::-webkit-slider-runnable-track",
  "::-webkit-slider-thumb",
  "::-moz-range-progress",
  "::-moz-range-thumb",
  "::-moz-range-track",
]);
// The reader's top-layer CV owner has a backdrop rule even in an inert capture.
// It is an ordinary pseudo-element; its existence cannot invalidate all flow.
elements.add("::backdrop");
const property = (prop) => prop.toLowerCase().replace(/^-(?:webkit|moz|ms|o)-/u, "");
const paint = (prop) =>
  /^(?:color|background(?:-.+)?|border(?:-(?:top|bottom|left|right|inline-start|inline-end|block-start|block-end|inline|block))?-color|box-shadow|text-shadow|text-decoration(?:-.+)?|scrollbar-color|opacity|z-index|outline(?:-.+)?|fill|stroke)$/u.test(
    property(prop),
  );
const paintDeclaration = (decl) =>
  paint(decl.prop) ||
  (property(decl.prop) === "visibility" && /^(?:hidden|visible)$/iu.test(decl.value.trim()));
const critical = (prop) =>
  /^(?:all|position|transform|translate|rotate|scale|perspective|filter|backdrop-filter|zoom|writing-mode|overflow(?:-x|-y)?|content-visibility|animation(?:-.+)?|transition(?:-.+)?|scroll-snap-type)$/u.test(
    property(prop),
  );
const introducesMotion = (decl) =>
  /^(?:animation|transition)(?:-|$)/u.test(property(decl.prop)) &&
  !(
    /^none$/iu.test(decl.value.trim()) ||
    (/^(?:animation|transition)-duration$/u.test(property(decl.prop)) &&
      /^0(?:s|ms)?(?:\s*,\s*0(?:s|ms)?)*$/u.test(decl.value.trim()))
  );
const scrollValue = (value) =>
  /\b(?:scroll-state|(?:scroll|view|anchor|anchor-size|scroll-progress|view-progress|container-progress)\s*\()/iu.test(
    value,
  ) ||
  (value.includes("\\") && value.includes("("));
function project(selector) {
  if (selector.includes("\\")) throw Error("escaped selector");
  let unstable = false;
  const pseudos = new Set([null]);
  const result = selectorParser((tree) => {
    tree.walkPseudos((node) => {
      const name = node.value.toLowerCase();
      if (name.includes("\\") || (!dynamic.has(name) && !staticPseudos.has(name) && !elements.has(name)))
        throw Error("unknown selector pseudo " + name);
      if (dynamic.has(name)) unstable = true;
      if (elements.has(name)) pseudos.add(name);
    });
    const projectedPseudo = (node) =>
      dynamic.has(node.value?.toLowerCase()) ||
      elements.has(node.value?.toLowerCase()) ||
      (node.nodes ?? []).some(projectedPseudo);
    tree.walkPseudos((node) => {
      if (projectedPseudo(node)) {
        // Replace the entire containing logical pseudo, including :not and nth-of.
        // Keeping only an inner * would turn :not(:hover) into false :not(*).
        node.replaceWith(
          selectorParser.pseudo({
            value: ":is",
            nodes: [selectorParser.selector({ nodes: [selectorParser.universal({ value: "*" })] })],
          }),
        );
      }
    });
  }).processSync(selector);
  return { selector: result, unstable, pseudos: [...pseudos] };
}
export function nativeGeometryCssPolicy(css) {
  return policies(css, () => {
    const result = { safe: true, dynamic: [], temporal: [], visibility: [], mutations: [] };
    try {
      const root = postcss.parse(css);
      root.walkAtRules((rule) => {
        if (
          ![
            "media",
            "supports",
            "font-face",
            "keyframes",
            "-webkit-keyframes",
            "property",
            "container",
            "layer",
            "scope",
            "charset",
            "namespace",
            "font-feature-values",
            "counter-style",
            "page",
          ].includes(rule.name.toLowerCase()) ||
          /scroll-state|timeline|:(?:hover|active|focus|target|in-view)|\\/iu.test(rule.params)
        )
          result.safe = false;
        if (rule.name.toLowerCase() === "scope" && /\[\s*(?:style|data-virtual-box)\b/iu.test(rule.params))
          result.safe = false;
      });
      root.walkDecls((decl) => {
        if (
          decl.prop.includes("\\") ||
          /^(?:scroll-timeline|view-timeline|timeline-scope|animation-timeline|anchor-|position-(?:anchor|area|try|visibility))/iu.test(
            decl.prop,
          ) ||
          scrollValue(decl.value)
        )
          result.safe = false;
      });
      root.walkRules((rule) => {
        if (rule.parent?.type === "atrule" && /keyframes$/iu.test(rule.parent.name)) return;
        let conditional = false,
          parent = rule.parent;
        while (parent) {
          if (parent.type === "rule") throw Error("nested selector");
          if (parent.type === "atrule" && ["media", "container"].includes(parent.name.toLowerCase()))
            conditional = true;
          parent = parent.parent;
        }
        const decls = (rule.nodes ?? []).filter((node) => node.type === "decl");
        if (decls.every((d) => paintDeclaration(d))) return;
        const projected = project(rule.selector);
        if (
          (decls.some((d) => !paintDeclaration(d)) &&
            /\[\s*(?:style|data-virtual-box)\b/iu.test(rule.selector)) ||
          decls.some((d) => critical(d.prop) && (conditional || /\bvar\s*\(|^inherit$/iu.test(d.value)))
        )
          result.mutations.push(projected.selector);
        if (
          decls.some((d) => !paintDeclaration(d) && /attr\(\s*(?:style|data-virtual-box)\b/iu.test(d.value))
        )
          result.safe = false;
        if (projected.unstable && decls.some((d) => !paintDeclaration(d)))
          result.dynamic.push(projected.selector);
        if (decls.some(introducesMotion))
          result.temporal.push(
            ...projected.pseudos
              .filter((pseudo) => pseudo || decls.some((d) => d.important && introducesMotion(d)))
              .map((pseudo) => ({ selector: projected.selector, pseudo })),
          );
        if (decls.some((d) => property(d.prop) === "content-visibility"))
          result.visibility.push(
            ...projected.pseudos.map((pseudo) => ({ selector: projected.selector, pseudo })),
          );
      });
    } catch (error) {
      result.safe = false;
      result.reason = error.message;
    }
    result.dynamic = [...new Set(result.dynamic)];
    for (const name of ["temporal", "visibility"])
      result[name] = [...new Map(result[name].map((row) => [JSON.stringify(row), row])).values()];
    return result;
  });
}

/** Source is parsed once per actual page production, before its four profiles.
 * Cached descriptors are sanitized by createReadingFragmentTree separately. */
export async function prepareNativeGeometryPolicy(source, store, css = "") {
  let passive = true;
  const sheets = [css],
    links = [],
    inlineTemporal = [],
    inlineVisibility = [],
    inlineCritical = [];
  const visit = (node) => {
    const attrs = Object.fromEntries((node.attrs ?? []).map((a) => [a.name, a.value])),
      tag = node.tagName;
    if (tag) {
      if (
        Object.keys(attrs).some((name) => /^on/iu.test(name)) ||
        (tag === "script" &&
          (node.namespaceURI !== "http://www.w3.org/1999/xhtml" ||
            attrs.type?.trim().toLowerCase() !== "application/json")) ||
        [
          "iframe",
          "object",
          "embed",
          "marquee",
          "animate",
          "animateMotion",
          "animateTransform",
          "set",
        ].includes(tag) ||
        (node.namespaceURI === "http://www.w3.org/1999/xhtml" && (tag.includes("-") || attrs.is)) ||
        (tag === "template" && Object.keys(attrs).some((name) => name.startsWith("shadowroot"))) ||
        (tag === "meta" && attrs["http-equiv"]?.toLowerCase() === "refresh")
      )
        passive = false;
      if (tag === "style") sheets.push((node.childNodes ?? []).map((child) => child.value ?? "").join(""));
      if (tag === "link" && attrs.rel?.split(/\s+/u).includes("stylesheet")) links.push(attrs.href ?? "");
      if (attrs.style) {
        if (
          /(?:^|;)\s*(?:all|position|transform|translate|rotate|scale|perspective|filter|backdrop-filter|zoom|writing-mode|overflow(?:-x|-y)?|content-visibility|animation(?:-[a-z-]+)?|transition(?:-[a-z-]+)?|scroll-snap-type)\s*:/iu.test(
            attrs.style,
          )
        )
          inlineCritical.push("[style]");
        if (attrs.style.includes("\\") || scrollValue(attrs.style)) passive = false;
        if (/content-visibility/iu.test(attrs.style)) inlineVisibility.push("[style]");
        if (/(?:animation|transition)\s*[:;-]/iu.test(attrs.style)) inlineTemporal.push("[style]");
      }
    }
    for (const child of node.childNodes ?? []) visit(child);
    if (node.content) visit(node.content);
  };
  try {
    visit(parse(source));
  } catch {
    passive = false;
  }
  if (!passive) return { version: 1, safe: false, reason: "active-or-unknown-source" };
  for (const href of new Set(links)) {
    const match = /([a-f0-9]{64})\.css(?:$|[?#])/u.exec(href);
    if (!match) return { version: 1, safe: false, reason: "unproved-stylesheet" };
    let bytes;
    try {
      bytes = await store.get(match[1]);
    } catch {
      return { version: 1, safe: false, reason: "unreadable-stylesheet" };
    }
    if (!bytes) return { version: 1, safe: false, reason: "missing-stylesheet" };
    sheets.push(bytes.toString("utf8"));
  }
  const plans = [...new Set(sheets)].map(nativeGeometryCssPolicy);
  return {
    version: 1,
    safe: plans.every((plan) => plan.safe),
    reason: plans.every((plan) => plan.safe) ? null : "scroll-or-unknown-css",
    dynamic: [...new Set(plans.flatMap((plan) => plan.dynamic))],
    mutations: [...new Set([...plans.flatMap((plan) => plan.mutations), ...inlineCritical])].join(","),
    temporal: [
      ...plans.flatMap((plan) => plan.temporal),
      ...inlineTemporal.map((selector) => ({ selector, pseudo: null })),
    ],
    visibility: [
      ...plans.flatMap((plan) => plan.visibility),
      ...inlineVisibility.map((selector) => ({ selector, pseudo: null })),
    ],
  };
}
