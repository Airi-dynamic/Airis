import { validateRef } from "./navigation-protocol.mjs";

export function navigationContexts(values = []) {
  if (!Array.isArray(values)) throw Error("navigation pack contexts must be an array");
  const refs = new Map();
  for (const value of values) {
    validateRef(value);
    const old = refs.get(value.hash);
    if (old && (old.data !== value.data || old.bytes !== value.bytes))
      throw Error("conflicting navigation pack context identity");
    refs.set(value.hash, { hash: value.hash, data: value.data, bytes: value.bytes });
  }
  return [...refs.values()].sort((a, b) => a.hash.localeCompare(b.hash));
}
export const navigationContextAttribute = (values) => {
  const refs = navigationContexts(values);
  return refs.length
    ? ' data-symbol-contexts="' +
        JSON.stringify(refs)
          .replaceAll("&", "&amp;")
          .replaceAll('"', "&quot;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;") +
        '"'
    : "";
};

export const symbolCommentsAttribute = (file) =>
  file
    ? ' data-symbol-comments="' +
      file
        .replaceAll("&", "&amp;")
        .replaceAll('"', "&quot;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;") +
      '"'
    : "";

export function navigationScript(html, collection, runtime, contexts = [], commentsFile = null) {
  const base = "../".repeat(collection.split("/").filter(Boolean).length) + "symbol-assets/";
  return html.replace(
    /<\/body>/i,
    `<script defer src="${base}${runtime}.js" data-symbol-base="${base}"${navigationContextAttribute(contexts)}${symbolCommentsAttribute(commentsFile)}></script></body>`,
  );
}
