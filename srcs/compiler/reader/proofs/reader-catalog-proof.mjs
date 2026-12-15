/** Attach the current file to its reader context on every domain execution;
 * only the common catalog's proof core is reusable across files/index roots.
 * Resource integrity and publication attachment remain the release runner's
 * responsibility, just as for the enclosing delivered-domain proof. */
import { ReaderFeatureReader } from "../../../src/shared/reader/reader-features.mjs";
import { searchReaderSymbols } from "../../../src/shared/navigation/reader-symbol-search.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { auditReaderCatalog } from "./reader-catalog-proof-kernel.mjs";
export async function proveReaderCatalog({ memo, verifier, reader, index, file, root, capability, budget }) {
  if (!/^[a-f0-9]{64}$/u.test(verifier ?? ""))
    throw Error("catalog proof needs an explicit validator identity");
  // This public query verifies selected variant, registry membership, original
  // base index, and the file's frozen byte identity before the memo is consulted.
  const context = await reader.query({ op: "reader", index, file, featureOp: "context" });
  if (context.status !== "result" || !root.readerFeatures?.root)
    throw Error("reader catalog context is unavailable");
  const features = new ReaderFeatureReader(reader),
    attachment = root.readerFeatures;
  const scopes = await features.required(attachment.root, "scopes");
  const target = await features.required(scopes, context.context);
  const actual = await features.context(target, attachment.index);
  if (actual.context !== context.context) throw Error("reader catalog attachment changed context");
  const currentCapability = await features.symbolCapability(target);
  if (keyOf(currentCapability) !== keyOf(capability))
    throw Error("reader catalog capability differs from file claim");
  const catalog =
    (await reader.lookup(target, "symbolCatalog")) ?? (await reader.lookup(target, "workspaceSymbols"));
  const search = await features.required(target, "symbolSearch");
  if (!catalog) throw Error("reader catalog source missing");
  return memo.prove({
    kind: "reader-catalog-domain",
    verifier,
    inputs: { context: context.context, catalog, search, capability, maxPages: budget },
    accept: (value) =>
      value?.schema === "ReaderCatalogDomain/1" &&
      Number.isSafeInteger(value.pages) &&
      value.pages > 0 &&
      value.pages <= budget &&
      value.domain?.status === capability.status &&
      Number.isSafeInteger(value.domain.count) &&
      value.domain.count >= 0 &&
      /^[a-f0-9]{64}$/u.test(value.domain.records ?? "") &&
      value.domain.complete === (capability.complete === true),
    run: () =>
      auditReaderCatalog(
        capability,
        (after) => searchReaderSymbols(reader, search, { prefix: "", after }, (ref) => features.json(ref)),
        { maxPages: budget },
      ),
  });
}
