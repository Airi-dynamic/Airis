import { canonical, digest } from "../../storage/content-identity.mjs";
import { SEMANTIC_IR_VERSION, isPlainSemanticDocument } from "../article/semantic-delivery-contract.mjs";
import { hasNativeSemanticContributions, semanticPayloads } from "../article/semantic-contributions.mjs";
import { recordSemanticObject } from "../../storage/storage-observation.mjs";
export { SEMANTIC_IR_VERSION };
const freshBlocks = new WeakMap();
export const releaseFreshSemanticBlock = (token) => {
  if (token) freshBlocks.delete(token);
};
/** Only a successful live publisher can issue this token. It never crosses a
 * worker port or enters the persisted block/reference representation. */
export function consumeFreshSemanticBlock(token, store, reference) {
  if (!token) return null;
  const fresh = freshBlocks.get(token);
  freshBlocks.delete(token);
  if (
    !fresh ||
    fresh.root !== store.root ||
    fresh.body !== reference.body ||
    fresh.input !== reference.input ||
    fresh.utf8Bytes !== reference.utf8Bytes ||
    fresh.utf16Length !== reference.utf16Length
  )
    throw Error("fresh semantic block differs from its published producer");
  // The ordinary read records this child in the current semantic observation.
  // Reusing an owned publication must preserve that reachability dependency.
  recordSemanticObject(store.root, fresh.body);
  return { html: fresh.html, body: fresh.body };
}
export function isSemanticDocument(value) {
  return hasNativeSemanticContributions(value) || isPlainSemanticDocument(value);
}
export const semanticBlockInputKey = (input) => digest(canonical(input));
export async function persistSemanticBlock(store, html, input, sourcePosition, { onPublished } = {}) {
  const bytes = Buffer.from(html);
  const normalized = bytes.toString("utf8");
  const reference = {
    kind: "block",
    version: SEMANTIC_IR_VERSION,
    input: semanticBlockInputKey(input),
    body: await store.put(bytes),
    utf16Length: normalized.length,
    utf8Bytes: bytes.length,
    sourcePosition: sourcePosition ?? null,
  };
  if (onPublished) {
    const token = Object.freeze({});
    freshBlocks.set(token, {
      root: store.root,
      html: normalized,
      body: reference.body,
      input: reference.input,
      utf8Bytes: reference.utf8Bytes,
      utf16Length: reference.utf16Length,
    });
    try {
      onPublished(token);
    } catch (error) {
      freshBlocks.delete(token);
      throw error;
    }
  }
  return reference;
}
const invalidBlock = (message) => {
  throw Object.assign(Error(message), { code: "SEMANTIC_BLOCK_INVALID" });
};
export async function readSemanticBlock(store, reference) {
  const bytes = await store.get(reference.body);
  if (!bytes || bytes.length !== reference.utf8Bytes) invalidBlock("missing or corrupt semantic block");
  const html = bytes.toString("utf8");
  if (html.length !== reference.utf16Length) invalidBlock("semantic block UTF-16 length mismatch");
  return html;
}
/** Explicit compatibility adapter. The block/page pipeline consumes references. */
export async function materializeSemanticDocument(store, plan) {
  if (!isSemanticDocument(plan)) throw Error("invalid semantic document IR");
  const parts = [];
  for (const part of semanticPayloads(plan))
    parts.push(part.kind === "literal" ? part.text : await readSemanticBlock(store, part));
  return parts.join("");
}
