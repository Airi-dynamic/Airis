import postcss from "postcss";
import selectorParser from "postcss-selector-parser";
import { createMinimapCssAnalysisCache } from "./minimap-css-analysis-cache.mjs";
import {
  prepareMinimapSidebarSource,
  freezeMinimapSidebarSource,
} from "../delivery/minimap-sidebar-delivery.mjs";
const analyses = createMinimapCssAnalysisCache();
const ambientPseudo = (name) => [":has", ":empty", ":dir"].includes(name.toLowerCase());
function generatedContentState(value) {
  const tokens = value
    .replace(/"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\/\*[\s\S]*?\*\//gu, " ")
    .replace(/\\([\da-fA-F]{1,6})\s?|\\(.)/gu, (_, hex, char) => {
      if (!hex) return char;
      const point = parseInt(hex, 16);
      return point && point <= 0x10ffff ? String.fromCodePoint(point) : "\ufffd";
    });
  return /\b(?:counters?\s*\(|(?:no-)?(?:open|close)-quote\b)/iu.test(tokens);
}
/** Treat relational state as unknown while keeping static selector constraints.
 * A negation containing an unknown term can match either way. Logical unions
 * retain their branches so article-local :has rules do not become global. */
function potentialAmbientSelector(subject) {
  const potential = subject.clone(),
    unknown = (node) => ambientPseudo(node.value ?? "") || (node.nodes ?? []).some(unknown);
  potential.walkPseudos((node) => {
    const name = node.value.toLowerCase();
    if (ambientPseudo(name) || (unknown(node) && ![":is", ":where"].includes(name)))
      node.replaceWith(
        selectorParser.pseudo({
          value: ":is",
          nodes: [selectorParser.selector({ nodes: [selectorParser.universal({ value: "*" })] })],
        }),
      );
  });
  return potential.toString();
}
/** Capture dependencies crossing a shadow camera's document boundary. Native
 * fragment containers and selectors inside that shadow remain unchanged. */
export function nativeSourceRetirementDependencies(css) {
  return analyses(css, () => {
    const volatile = new Set(),
      ordinal = new Set(),
      ambient = new Set();
    let reason, beforeMainReason;
    try {
      const root = postcss.parse(css);
      root.walkAtRules((rule) => {
        if (
          ["import", "scope", "namespace"].includes(rule.name.toLowerCase()) ||
          /scroll-state|style\s*\(|\\/iu.test(rule.params)
        )
          reason ??= "external-css-context";
      });
      root.walkDecls((decl) => {
        if (
          decl.prop.includes("\\") ||
          (decl.value.includes("\\") && decl.value.includes("(")) ||
          /url\(\s*["']?#/iu.test(decl.value) ||
          /^(?:anchor-|position-anchor|scroll-timeline|view-timeline|timeline-scope|animation-timeline)/iu.test(
            decl.prop,
          ) ||
          /\b(?:anchor|anchor-size|scroll|view)\s*\(/iu.test(decl.value)
        )
          reason ??= "document-resource-or-timeline";
        // Counter and quote state follows document traversal, not computed style.
        // Include custom values which can supply content tokens through var().
        if (
          /^counter-(?:increment|reset|set)$/iu.test(decl.prop) ||
          ((decl.prop.toLowerCase() === "content" || decl.prop.startsWith("--")) &&
            generatedContentState(decl.value))
        )
          beforeMainReason ??= "before-main-generated-content-context";
      });
      root.walkRules((rule) => {
        if (rule.parent?.type === "atrule" && /keyframes$/iu.test(rule.parent.name)) return;
        // Removing hidden descendants cannot change ordinary attribute/ancestor
        // matches outside their tree. Parse only structural/cross-boundary reads.
        if (
          !/:(?:has|empty|dir|host|nth-|first-|last-|only-)\b|::(?:part|slotted)\b|[+~\\]/iu.test(
            rule.selector,
          )
        )
          return;
        selectorParser((tree) => {
          for (const branch of tree.nodes) {
            let relational = false,
              rank = false,
              sibling = false;
            branch.walkCombinators((node) => {
              if (["+", "~"].includes(node.value.trim())) sibling = true;
            });
            branch.walkPseudos((node) => {
              const name = node.value.toLowerCase();
              if (name.includes("\\") || [":host", ":host-context", "::part", "::slotted"].includes(name))
                reason ??= "cross-shadow-selector";
              if ([":has", ":empty", ":dir"].includes(name)) relational = true;
              if (/^:(?:nth-|first-|last-|only-)/u.test(name)) rank = true;
            });
            const subject = branch.clone();
            subject.walkPseudos((node) => {
              if (/^::|^:(?:before|after|first-line|first-letter)$/u.test(node.value)) node.remove();
            });
            if (!subject.nodes.length) subject.append(selectorParser.universal({ value: "*" }));
            if (relational) {
              volatile.add(subject.toString());
              ambient.add(potentialAmbientSelector(subject));
            }
            if (rank || sibling) {
              const broad = subject.clone();
              const hasOrder = (node) =>
                /^:(?:nth-|first-|last-|only-)/u.test(node.value ?? "") ||
                (node.type === "combinator" && ["+", "~"].includes(node.value.trim())) ||
                (node.nodes ?? []).some(hasOrder);
              // A negated sibling/rank predicate is unknown too. Merely testing its
              // current false match could allow sidebar insertion to make it true.
              broad.walkPseudos((node) => {
                if (hasOrder(node))
                  node.replaceWith(
                    selectorParser.pseudo({
                      value: ":is",
                      nodes: [selectorParser.selector({ nodes: [selectorParser.universal({ value: "*" })] })],
                    }),
                  );
              });
              for (const node of [...broad.nodes])
                if (node.type === "combinator" && ["+", "~"].includes(node.value.trim())) {
                  const at = broad.index(node);
                  let start = at - 1;
                  while (start >= 0 && broad.nodes[start].type !== "combinator") start--;
                  for (const previous of broad.nodes.slice(start + 1, at + 1)) previous.remove();
                }
              ordinal.add(broad.toString());
            }
          }
        }).processSync(rule.selector);
      });
    } catch {
      reason ??= "unknown-css-context";
    }
    return {
      reason,
      beforeMainReason,
      volatile: [...volatile],
      ordinal: [...ordinal],
      ambient: [...ambient],
    };
  });
}

/** Call after source geometry and immutable fragments have closed, before the
 * native cameras paint them. Capture the real sidebar continuation before
 * pruning; failed dependency closure keeps the original source available. */
export async function retireNativeMinimapSource({
  page,
  pageName,
  programs,
  css,
  session,
  beforeMain = false,
  onProgress = () => {},
}) {
  const started = performance.now();
  let sourceCaptureMs = 0;
  const finish = (result) => {
    const value = {
      ...result,
      retiredNodes: result.retiredNodes ?? 0,
      sourceCaptureMs,
      retirementMs: performance.now() - started - sourceCaptureMs,
    };
    onProgress({ phase: "native-source-retired", ...value });
    return value;
  };
  const source = await page.evaluate(() => {
    const article = document.querySelector(".content");
    if (!article || getComputedStyle(article).display !== "none" || document.adoptedStyleSheets.length)
      return { reason: "unavailable-hidden-source" };
    // Qualify the closed source before sidebar preparation can mutate panes.
    // In particular, an author's live component must keep the original order
    // even when pruning would later have declined to retire that component.
    if (
      article.querySelector(
        "iframe,object,embed,marquee,animate,animateMotion,animateTransform,set,template[shadowrootmode]",
      ) ||
      [...article.querySelectorAll("*")].some(
        (node) => node.localName.includes("-") || node.hasAttribute("is"),
      )
    )
      return { reason: "active-source-component" };
    for (const node of article.querySelectorAll("*"))
      for (const attr of node.attributes) {
        if (
          /^on/iu.test(attr.name) ||
          /url\(\s*["']?#/iu.test(attr.value) ||
          (node.namespaceURI === "http://www.w3.org/2000/svg" &&
            ["href", "xlink:href"].includes(attr.name) &&
            attr.value.startsWith("#"))
        )
          return { reason: "document-local-reference" };
      }
    if (
      [document.documentElement, document.body].some(
        (node) =>
          getComputedStyle(node).containerType !== "normal" ||
          getComputedStyle(node).containerName !== "none",
      )
    )
      return { reason: "outer-query-container" };
    return {
      sheets: [...document.styleSheets].map((sheet) =>
        sheet.ownerNode instanceof HTMLStyleElement
          ? { css: sheet.ownerNode.textContent }
          : sheet.ownerNode instanceof HTMLLinkElement
            ? { href: sheet.ownerNode.href }
            : {},
      ),
    };
  });
  if (source.reason) return finish({ retired: false, reason: source.reason });
  const styles = [];
  for (const sheet of source.sheets) {
    if (typeof sheet.css === "string") {
      styles.push(sheet.css);
      continue;
    }
    const digest = /([a-f0-9]{64})\.css(?:$|[?#])/u.exec(sheet.href ?? "")?.[1];
    const bytes = digest && session ? await session.store.get(digest) : null;
    if (!bytes) return finish({ retired: false, reason: "unavailable-stylesheet-source" });
    styles.push(bytes.toString("utf8"));
  }
  const dependencies = nativeSourceRetirementDependencies([...new Set(styles)].join("\n"));
  if (dependencies.reason) return finish({ retired: false, reason: dependencies.reason });
  // Preparing the real sidebar changes its hidden/list/part state and adds an
  // explorer. Main painting used to precede those changes. Decide eligibility
  // before creating that adapter; a fallback must retain the original timing.
  if (beforeMain) {
    if (dependencies.beforeMainReason)
      return finish({ retired: false, reason: dependencies.beforeMainReason });
    const reason = await page.evaluate(({ ambient, ordinal }) => {
      try {
        if (
          ambient.some(
            (selector) => document.documentElement.matches(selector) || document.body.matches(selector),
          )
        )
          return "before-main-ambient-sidebar-dependency";
        const probe = document.createElement("div");
        probe.dataset.minimapAtlas = "";
        probe.style.cssText =
          "position:fixed;left:0;top:0;z-index:2147483647;background:var(--bg);pointer-events:none;overflow:hidden;contain:strict;width:128px;height:1px";
        document.body.append(probe);
        try {
          if (ambient.some((selector) => probe.matches(selector)))
            return "before-main-ambient-sidebar-dependency";
          if (ordinal.some((selector) => probe.matches(selector))) return "before-main-camera-order";
        } finally {
          probe.remove();
        }
      } catch {
        return "before-main-unknown-selector";
      }
      return null;
    }, dependencies);
    if (reason) return finish({ retired: false, reason });
  }
  const captureStarted = performance.now();
  const inventory = await prepareMinimapSidebarSource({ page, pageName, programs, css });
  sourceCaptureMs = performance.now() - captureStarted;
  if (!inventory) return finish({ retired: false, reason: "no-sidebar-continuation" });
  // A remote immutable DTO retains neither a source DOM node nor a second host
  // copy of every row. Its original pane widths are captured before pruning.
  const inputs = await page.evaluateHandle(() => window.minimapSidebarBuild.captureSourceInputs());
  let committed = false,
    result;
  try {
    result = await page.evaluate(({ volatile, ordinal }) => {
      const article = document.querySelector(".content");
      const probe = document.createElement("div");
      probe.dataset.minimapAtlas = "";
      probe.style.cssText =
        "position:fixed;left:0;top:0;z-index:2147483647;background:var(--bg);pointer-events:none;overflow:hidden;contain:strict;width:128px;height:1px";
      document.body.append(probe);
      try {
        if (ordinal.some((selector) => probe.matches(selector)))
          return { retired: false, reason: "ambient-camera-order" };
        if (
          [document.documentElement, document.body].some(
            (node) =>
              getComputedStyle(node).containerType !== "normal" ||
              getComputedStyle(node).containerName !== "none",
          )
        )
          return { retired: false, reason: "outer-query-container" };
        const watched = [document.documentElement, document.body, ...document.body.children];
        const computed = () =>
          watched
            .map((node) => {
              const style = getComputedStyle(node);
              return [...style].map((name) => name + ":" + style.getPropertyValue(name)).join(";");
            })
            .join("\n");
        const reads = () =>
          volatile.map(
            (selector) =>
              new Set(
                [...document.querySelectorAll(selector)].filter(
                  (node) =>
                    !article.contains(node) &&
                    (watched.includes(node) ||
                      (getComputedStyle(node).visibility === "visible" && node.getClientRects().length)),
                ),
              ),
          );
        const before = computed(),
          matches = reads(),
          owners = [...document.styleSheets].map((sheet) => sheet.ownerNode),
          keep = new Set([article]);
        // Preserve the original owners and every ancestor needed to leave them in
        // place. Removing other siblings cannot change stylesheet cascade order.
        for (const owner of owners)
          if (owner && article.contains(owner))
            for (let node = owner; node && node !== article; node = node.parentElement) keep.add(node);
        const removed = [];
        let retiredNodes = 0;
        const prune = (parent) => {
          for (const node of [...parent.childNodes])
            if (keep.has(node)) {
              if (!owners.includes(node)) prune(node);
            } else {
              retiredNodes += node.nodeType === Node.ELEMENT_NODE ? 1 + node.querySelectorAll("*").length : 0;
              removed.push({ parent, node, next: node.nextSibling });
              node.remove();
            }
        };
        const restore = () => {
          for (const { parent, node, next } of removed.toReversed()) parent.insertBefore(node, next);
        };
        prune(article);
        let stable = false;
        try {
          const after = reads();
          stable =
            computed() === before &&
            owners.length === document.styleSheets.length &&
            owners.every((owner, i) => document.styleSheets[i].ownerNode === owner) &&
            matches.every(
              (set, i) => set.size === after[i].size && [...set].every((node) => after[i].has(node)),
            );
        } catch {
          restore();
          return { retired: false, reason: "unknown-ambient-selector" };
        }
        if (!stable) {
          restore();
          return { retired: false, reason: "ambient-source-dependency" };
        }
        window.__minimapSourceRetirement = { removed };
        return { retired: true, retiredNodes, retainedNodes: article.querySelectorAll("*").length };
      } finally {
        probe.remove();
      }
    }, dependencies);
    if (result.retired) {
      await freezeMinimapSidebarSource({ page, css, inputs });
      committed = true;
    }
  } finally {
    await inputs.dispose();
    await page.evaluate((committed) => {
      const state = window.__minimapSourceRetirement;
      if (state && !committed)
        for (const { parent, node, next } of state.removed.toReversed()) parent.insertBefore(node, next);
      if (committed) {
        window.minimapBuild?.dispose();
        delete window.minimapBuild;
        delete window.minimapNativeDescription;
      }
      delete window.__minimapSourceRetirement;
    }, committed);
  }
  return finish(result);
}
