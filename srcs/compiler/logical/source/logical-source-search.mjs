import { setImmediate as yieldIO } from "node:timers/promises";
import { projectArticleSearchSteps } from "../../../render/search/project-article-search-core.mjs";
import { searchFoldDependencies } from "../../../src/shared/search/search-projection.mjs";
import { htmlSearchAdapter } from "../../../scripts/search/search-html-adapter.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { searchFoldProofValid } from "../../../src/shared/search/search-projection.mjs";

/** Bind the ordinary disclosure observer to identities supplied by the native
 * producer. The temporary names only connect this traversal's controls; they
 * are never Web names or persisted node identities. */
export function nativeSearchFoldDependencies(first, root, identity) {
  const references = new Map();
  const proof = searchFoldDependencies(first, root, {
    ...htmlSearchAdapter,
    attr(node, name) {
      if (name === "id") {
        const reference = identity(node);
        if (reference) {
          const token = "\0" + references.size;
          references.set(token, reference);
          return token;
        }
      }
      return htmlSearchAdapter.attr(node, name);
    },
  });
  let complete = proof.complete;
  const controls = [];
  for (const { name, tag: _tag, root: _root, ...defaults } of proof.controls) {
    const reference = references.get(name);
    if (reference) controls.push({ ...reference, ...defaults });
    else complete = false;
  }
  return { controls, complete };
}

/** Literal controls use the same names/source coordinates as the structural
 * writer. Binding follows namespace/coordinate placement, never the source's
 * temporary SQL row number. */
export function bindNativeSearchFoldDependencies(proof, sourceIdentity) {
  if (
    !proof ||
    typeof proof.complete !== "boolean" ||
    !Array.isArray(proof.controls) ||
    Object.keys(proof).some((key) => !["controls", "complete"].includes(key))
  )
    throw Error("Native search disclosure dependencies are unavailable");
  const controls = proof.controls.map(({ name, occurrence, tag, ...defaults }) => {
    if (
      typeof tag !== "string" ||
      !tag ||
      (name !== undefined && (typeof name !== "string" || !name)) ||
      (name !== undefined && occurrence !== undefined) ||
      (name === undefined &&
        (!occurrence ||
          typeof occurrence.occurrence !== "string" ||
          !occurrence.occurrence ||
          !Number.isSafeInteger(occurrence.offset) ||
          occurrence.offset < 0 ||
          !Number.isSafeInteger(occurrence.local) ||
          occurrence.local < 0 ||
          Object.keys(occurrence).some((key) => !["occurrence", "offset", "local"].includes(key))))
    )
      throw Error("Native search control lost its structural identity");
    return {
      key: name ? keyOf("named", name, tag) : keyOf("source-literal", sourceIdentity, occurrence, tag),
      ...defaults,
    };
  });
  const bound = { controls, complete: proof.complete };
  if (!searchFoldProofValid(bound)) throw Error("Native search disclosure proof is invalid");
  return bound;
}

/** The canonical traversal and allocator with records sent to the caller's
 * sinks. Its existing traversal checkpoints let input/cancellation run; the
 * result is metadata, not an empty/full search projection. */
export async function projectArticleSearchRecords(article, options) {
  const steps = projectArticleSearchSteps(
    article,
    { ...options, cacheProjection: false, onOwner: options.onOwner ?? (() => {}) },
    false,
    options.sectionDirectory,
  );
  try {
    for (;;) {
      options.signal?.throwIfAborted();
      const result = steps.next();
      if (result.done) return result.value;
      await yieldIO();
    }
  } finally {
    steps.return();
  }
}
