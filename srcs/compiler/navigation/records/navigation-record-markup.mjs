/** Stable per-document direct root capabilities, outside semantic NAV bytes. */
import { validateRef } from "../navigation-protocol.mjs";
import { canonical } from "../../storage/content-identity.mjs";
import { navigationRecordLocation } from "../../../src/shared/navigation/navigation-record-codec.mjs";
import { symbolCommentsAttribute } from "../navigation-markup.mjs";
import { compactInlineJson } from "../../../render/content/inline-payload.mjs";
export function navigationRecordRoots(values = []) {
  if (!Array.isArray(values)) throw Error("Navigation record roots must be an array");
  const rows = new Map();
  for (const value of values) {
    const index = validateRef(value.index),
      row = {
        index: { hash: index.hash, data: index.data, bytes: index.bytes },
        location: navigationRecordLocation(value.location),
      },
      old = rows.get(index.hash);
    if (old && canonical(old) !== canonical(row)) throw Error("Conflicting navigation record root");
    rows.set(index.hash, row);
  }
  return [...rows.values()].sort((a, b) => a.index.hash.localeCompare(b.index.hash));
}
export const navigationRecordAttribute = (values) => {
  const roots = navigationRecordRoots(values);
  return roots.length
    ? ' data-symbol-records="' +
        compactInlineJson(JSON.stringify(roots))
          .replaceAll("&", "&amp;")
          .replaceAll('"', "&quot;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;") +
        '"'
    : "";
};
export function navigationScript(html, collection, runtime, roots = [], commentsFile = null) {
  const base = "../".repeat(collection.split("/").filter(Boolean).length) + "symbol-assets/";
  return html.replace(
    /<\/body>/i,
    `<script defer src="${base}${runtime}.js" data-symbol-base="${base}"${navigationRecordAttribute(roots)}${symbolCommentsAttribute(commentsFile)}></script></body>`,
  );
}
