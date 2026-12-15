import postcss from "postcss";
import selectorParser from "postcss-selector-parser";
import { createMinimapCssAnalysisCache } from "./minimap-css-analysis-cache.mjs";
const stylesheetBindings = createMinimapCssAnalysisCache();
import { navigationRef } from "../../../src/shared/navigation/navigation-identity.mjs";
import { navigationBundleEntries } from "../../../src/shared/navigation/navigation-bundles.mjs";
import { minimapShardSlotPrefix } from "../../../src/shared/minimap/minimap-placement.mjs";

const attribute = "data-minimap-shard-address",
  navigation = ["data-symbols-map", "data-symbols-index"],
  attributes = [attribute, ...navigation];
function readsBindings(css) {
  return new Set(stylesheetBindings(css, () => [...computeReadsBindings(css)]));
}
function computeReadsBindings(css) {
  const used = new Set(),
    all = () => attributes.forEach((name) => used.add(name));
  try {
    const root = postcss.parse(css);
    root.walkRules((rule) =>
      selectorParser((tree) =>
        tree.walkAttributes((node) => {
          const name = node.attribute.toLowerCase();
          if (attributes.includes(name)) used.add(name);
        }),
      ).processSync(rule.selector),
    );
    root.walkAtRules((rule) => {
      if (rule.name.toLowerCase() === "import" || rule.params.includes("\\")) all();
      for (const name of attributes) if (rule.params.toLowerCase().includes(name)) used.add(name);
    });
    root.walkDecls((decl) => {
      // Ambiguous escaped functions retain actual bindings and author semantics.
      if (decl.value.includes("\\") && decl.value.includes("(")) all();
      for (const match of decl.value.replace(/\/\*[\s\S]*?\*\//gu, "").matchAll(/\battr\s*\(\s*([^)]*)/giu)) {
        const name = /^([a-z_-][a-z0-9_-]*)(?=\s|,|$)/iu.exec(match[1]);
        if (!name) all();
        else if (attributes.includes(name[1].toLowerCase())) used.add(name[1].toLowerCase());
      }
    });
  } catch {
    all();
  }
  return used;
}
function nativeNavigation(value) {
  try {
    const binding = JSON.parse(value);
    if (binding?.version === 3) {
      navigationBundleEntries(binding);
      return true;
    }
    if (
      binding?.version === 2 &&
      binding.projects &&
      typeof binding.projects === "object" &&
      !Array.isArray(binding.projects)
    ) {
      return Object.entries(binding.projects).every(
        ([project, ref]) => /^[a-f0-9]{64}$/u.test(project) && (ref === null || !!navigationRef(ref)),
      );
    }
    navigationRef(binding);
    return true;
  } catch {
    return false;
  }
}
/** Only producer-recorded DOM attributes can be removed. An identical spelling
 * in author text makes the count ambiguous and retains that actual binding. */
function withoutKnownAttributes(source, records, eligible) {
  const selected = [];
  for (const [name, value, spelling, count] of records ?? []) {
    if (
      !eligible(name, value) ||
      !Number.isSafeInteger(count) ||
      count < 1 ||
      !spelling.startsWith(" " + name + '="')
    )
      continue;
    const positions = [];
    let cursor = 0;
    for (;;) {
      const from = source.indexOf(spelling, cursor);
      if (from < 0) break;
      positions.push(from);
      cursor = from + spelling.length;
    }
    if (positions.length !== count) continue;
    for (const from of positions) selected.push({ from, to: from + spelling.length });
  }
  if (!selected.length) return source;
  selected.sort((a, b) => a.from - b.from);
  const parts = [];
  let cursor = 0;
  for (const { from, to } of selected) {
    if (from < cursor) return source;
    parts.push(source.slice(cursor, from));
    cursor = to;
  }
  parts.push(source.slice(cursor));
  return parts.join("");
}

export function minimapPlacementProjector(css) {
  const globalReads = readsBindings(css),
    knownNavigation = new Map(),
    projectedResources = new WeakMap();
  const projectsAttributes = (value) => /attr\s*\(|\\[^"\r\n]*\(/iu.test(JSON.stringify(value));
  const project = (resource, environmentReads) => {
    const { generatedShards, previewNavigation, ...input } = resource,
      ids = generatedShards ?? [],
      reads = new Set(globalReads);
    const unchanged = { resource: input, addressResource: input, placement: undefined, changed: false };
    if (/<link\b/iu.test(input.html)) return unchanged;
    for (const match of input.html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/giu))
      for (const name of readsBindings(match[1])) reads.add(name);
    for (const match of input.html.matchAll(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/giu))
      if (/attr\s*\(|\\[^"']*\(/iu.test(match[1] ?? match[2])) attributes.forEach((name) => reads.add(name));
    if (environmentReads || projectsAttributes([input.ancestors, input.articleAttributes]))
      attributes.forEach((name) => reads.add(name));
    const eligible = (name, value) => {
      if (!navigation.includes(name) || reads.has(name)) return false;
      if (!knownNavigation.has(value)) knownNavigation.set(value, nativeNavigation(value));
      return knownNavigation.get(value);
    };
    const html = withoutKnownAttributes(input.html, previewNavigation?.html, eligible);
    let ancestors = input.ancestors,
      articleAttributes = input.articleAttributes;
    for (const [index, records] of previewNavigation?.ancestors ?? []) {
      const row = ancestors?.[index];
      if (!row) continue;
      const attributes = withoutKnownAttributes(row.attributes, records, eligible);
      if (attributes !== row.attributes) {
        if (ancestors === input.ancestors) ancestors = [...ancestors];
        ancestors[index] = { ...row, attributes };
      }
    }
    const article = new Set(
      (previewNavigation?.article ?? [])
        .filter(([name, value]) => eligible(name, value))
        .map(([name, value]) => JSON.stringify([name, value])),
    );
    if (article.size)
      articleAttributes = articleAttributes.filter((row) => !article.has(JSON.stringify(row)));
    const addressResource =
      html !== input.html || ancestors !== input.ancestors || articleAttributes !== input.articleAttributes
        ? { ...input, html, ancestors, articleAttributes }
        : input;
    const normalized = {
      resource: addressResource,
      addressResource,
      placement: undefined,
      changed: addressResource !== input,
    };
    if (
      !ids.length ||
      ids.some((id) => !/^airi-shard-(?:0|[1-9][0-9]*)$/u.test(id)) ||
      reads.has(attribute) ||
      html.includes(minimapShardSlotPrefix)
    )
      return normalized;
    const owned = new Set(ids);
    if (owned.size !== ids.length) return normalized;
    // Exact attribute spellings come from our own final DOM clone, not a guessed
    // numeric pattern in arbitrary author HTML. No large parse tree is needed.
    const selected = [];
    for (const value of owned) {
      const spelling = " " + attribute + '="' + value + '"',
        from = html.indexOf(spelling);
      if (from < 0 || html.indexOf(spelling, from + spelling.length) !== -1) return normalized;
      selected.push({ value, from, to: from + spelling.length });
    }
    selected.sort((a, b) => a.from - b.from);
    const placement = [],
      parts = [];
    let cursor = 0;
    for (const row of selected) {
      const token = minimapShardSlotPrefix + placement.length;
      placement.push(row.value);
      parts.push(html.slice(cursor, row.from), " " + attribute + '="' + token + '"');
      cursor = row.to;
    }
    parts.push(html.slice(cursor));
    return {
      resource: { ...addressResource, html: parts.join("") },
      addressResource,
      placement,
      changed: true,
    };
  };
  return (resource, environment) => {
    const environmentReads = projectsAttributes(environment);
    // Actual descriptor production recursively freezes its resource. Other
    // callers retain the ordinary path and may supply mutable authored inputs.
    if (!Object.isFrozen(resource)) return project(resource, environmentReads);
    let variants = projectedResources.get(resource);
    if (!variants) {
      variants = new Map();
      projectedResources.set(resource, variants);
    }
    // The environment is read only for this conservative attr/escaped-function
    // predicate. JSON's quote boundaries keep it independent of resource fields.
    if (!variants.has(environmentReads)) variants.set(environmentReads, project(resource, environmentReads));
    return variants.get(environmentReads);
  };
}
