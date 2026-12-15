import { expandMinimapFragmentProfiles } from "../../../src/shared/minimap/minimap-fragment-pack.mjs";
const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
export function validNativeMinimapProduct(value) {
  return Boolean(
    value &&
    value.version === 1 &&
    hash(value.append) &&
    (value.prepend === null || hash(value.prepend)) &&
    Number.isSafeInteger(value.rows) &&
    value.rows >= 0 &&
    Number.isSafeInteger(value.profiles) &&
    value.profiles > 0,
  );
}
export async function readNativeMinimapProduct(store, reference) {
  if (!validNativeMinimapProduct(reference)) throw Error("invalid native minimap product");
  const append = await store.get(reference.append),
    prepend = reference.prepend ? await store.get(reference.prepend) : Buffer.alloc(0);
  if (!append || !prepend) throw Error("missing or corrupt native minimap product");
  return { append: append.toString("utf8"), prepend: prepend.toString("utf8") };
}
/** The prepared extension is independent of client/navigation scripts. A new
 * accepted body can retain it without restoring an obsolete complete page. */
export function applyNativeMinimapProduct(html, product) {
  if (typeof product?.append !== "string" || typeof product.prepend !== "string")
    throw Error("invalid native minimap extension");
  if (/<script\b[^>]*\bid=["']reading-live-layout["']/u.test(html))
    throw Error("native minimap needs its original base page");
  // A portable base can carry the old empty geometry slot. Replace that slot;
  // duplicate ids would make the reader consume its empty predecessor.
  html = html.replace(/<script\b(?=[^>]*\bid=["']reading-layout-seed["'])[^>]*>[\s\S]*?<\/script>/gu, "");
  if (product.prepend) html = html.replace(/<body\b[^>]*>/iu, (tag) => tag + product.prepend);
  const at = html.lastIndexOf("</body>");
  if (at < 0) throw Error("native minimap page has no body boundary");
  return html.slice(0, at) + product.append + html.slice(at);
}
export function nativeMinimapProductProfiles(product) {
  const marker = /<script\b(?=[^>]*\bid=["']reading-live-layout["'])[^>]*>/u.exec(product.append);
  const start = marker ? marker.index + marker[0].length : -1,
    end = start < 0 ? -1 : product.append.indexOf("</script>", start);
  const value = end < 0 ? null : JSON.parse(product.append.slice(start, end));
  if (value?.version !== 1 || !Array.isArray(value.profiles) || !value.profiles.length)
    throw Error("invalid native minimap layout");
  return expandMinimapFragmentProfiles(value);
}
