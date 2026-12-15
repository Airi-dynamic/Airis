import postcss from "postcss";
import selectorParser from "postcss-selector-parser";
import { createMinimapCssAnalysisCache } from "../source/minimap-css-analysis-cache.mjs";
import { MINIMAP_PUBLICATION_ATTRIBUTES } from "../../../src/shared/minimap/minimap-publication-inputs.mjs";
const stylesheetAttributes = createMinimapCssAnalysisCache();

const publicationAttributes = MINIMAP_PUBLICATION_ATTRIBUTES;
function readAttributes(css, used) {
  let root;
  try {
    root = postcss.parse(css);
  } catch {
    for (const name of publicationAttributes) used.add(name);
    return;
  }
  root.walkRules((rule) => {
    try {
      selectorParser((tree) =>
        tree.walkAttributes((node) => used.add(node.attribute.toLowerCase())),
      ).processSync(rule.selector);
    } catch {
      for (const name of publicationAttributes) used.add(name);
    }
  });
  // @scope and custom-selector preludes can read attributes without creating
  // an ordinary rule selector. Escaped preludes are kept conservatively.
  root.walkAtRules((rule) => {
    if (rule.name.toLowerCase() === "import" || rule.name.includes("\\") || rule.params.includes("\\"))
      for (const name of publicationAttributes) used.add(name);
    else
      for (const name of publicationAttributes) if (rule.params.toLowerCase().includes(name)) used.add(name);
  });
  root.walkDecls((decl) => {
    // Attribute-generated CSS values also consume the publication binding.
    // Keep escaped function names conservative instead of guessing their value.
    if (decl.value.includes("\\") && decl.value.includes("(")) {
      for (const name of publicationAttributes) used.add(name);
      return;
    }
    const value = decl.value.replace(/\/\*[\s\S]*?\*\//gu, "");
    for (const match of value.matchAll(/\battr\s*\(\s*([^)]*)/giu)) {
      const name = /^([a-z_-][a-z0-9_-]*)(?=\s|,|$)/iu.exec(match[1]);
      if (name) used.add(name[1].toLowerCase());
      else for (const name of publicationAttributes) used.add(name);
    }
  });
}
const attributes = (value, omitted) => value.filter(([name]) => !omitted.has(name));
function authorEnvironment(value, omitted) {
  return typeof value === "string"
    ? JSON.stringify(
        JSON.parse(value).map((identity) =>
          identity.map((part) =>
            part && !Array.isArray(part) && typeof part === "object" && Array.isArray(part.attributes)
              ? { ...part, attributes: attributes(part.attributes, omitted) }
              : part,
          ),
        ),
      )
    : value;
}
function projectInputs(profile, environment, omitted) {
  return {
    profile: { ...profile, authorEnvironment: authorEnvironment(profile.authorEnvironment, omitted) },
    environment: [
      authorEnvironment(environment[0], omitted),
      environment[1].map((rows) => attributes(rows, omitted)),
    ],
  };
}
/** A broad lookup bucket is not reuse authority. The restored record must
 * still prove every omitted binding unused in its complete captured markup. */
export function minimapPublicationLookup(profile, environment) {
  return projectInputs(profile, environment, new Set(publicationAttributes));
}

/** Fragment-local CSS consumption is small persistent business evidence. It
 * is independent of the current reader profile and never retains HTML. */
export function minimapResourceCssFacts(resource) {
  const used = new Set();
  for (const match of resource.html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/giu))
    readAttributes(match[1], used);
  if (/\bstyle\s*=\s*["'][^"']*(?:attr\s*\(|\\[^"']*\()/iu.test(resource.html))
    for (const name of publicationAttributes) used.add(name);
  return { version: 1, attributes: publicationAttributes.filter((name) => used.has(name)) };
}
export function validMinimapResourceCssFacts(value) {
  return (
    value?.version === 1 &&
    Array.isArray(value.attributes) &&
    value.attributes.every(
      (name, index) => publicationAttributes.includes(name) && value.attributes.indexOf(name) === index,
    )
  );
}

/** A publication locator cannot change layout unless the actual CSS reads it.
 * Public profiles retain the real author environment for consumer matching;
 * only the cache input removes these proven-unread compiler bindings. */
export function minimapCacheInputs(css) {
  const globalUsed = stylesheetAttributes(css, () => {
    const used = new Set();
    readAttributes(css, used);
    return [...used];
  });
  const omittedFor = (facts, profile, environment) => {
    if (!validMinimapResourceCssFacts(facts)) throw Error("Invalid native resource CSS facts");
    const used = new Set([...globalUsed, ...facts.attributes]);
    // Inline root custom properties are captured in the author environment,
    // outside this fragment. Unknown/escaped attr consumers must keep bindings.
    const rootStyles = String(profile.authorEnvironment ?? "") + JSON.stringify(environment);
    if (/attr\s*\(|\\[^"\r\n]*\(/iu.test(rootStyles))
      for (const name of publicationAttributes) used.add(name);
    return new Set(publicationAttributes.filter((name) => !used.has(name)));
  };
  const fromFacts = (facts, profile, environment) =>
    projectInputs(profile, environment, omittedFor(facts, profile, environment));
  const resolve = (resource, profile, environment) =>
    fromFacts(minimapResourceCssFacts(resource), profile, environment);
  resolve.fromFacts = fromFacts;
  resolve.publicationAttributes = (facts, profile, environment) => {
    const omitted = omittedFor(facts, profile, environment);
    return publicationAttributes.filter((name) => !omitted.has(name));
  };
  return resolve;
}
