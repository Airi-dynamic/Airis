/** Private identity for an authenticated, immutable capture/3 read. Ordinary
 * caller objects and their copies must still undergo lossless input hashing. */
import { keyOf } from "../storage/content-identity.mjs";
import { freezeNormalized } from "../reader/proofs/reader-normalized-pages.mjs";
import { splitReaderTelemetry } from "../reader/reader-telemetry.mjs";
const retained = new WeakMap();
export function readerAssemblyIdentity(capture) {
  if (capture.abi !== "airi-reader-capture/3" || !Array.isArray(capture.sections))
    throw Error("retained reader assembly requires authenticated capture/3");
  return keyOf(
    "OwnedReaderAssemblyInput/1",
    capture.adapter,
    capture.context,
    capture.toolDigest,
    capture.sections.filter((section) => section.key !== "raw"),
  );
}

// Call only after readReaderCapture has authenticated and decoded every
// semantic section. Page order and section order are part of this identity;
// raw evidence has its own independently validated attachment contract.
export function retainReaderAssemblyInput(features, capture) {
  if (capture.abi !== "airi-reader-capture/3" || !Array.isArray(capture.sections))
    throw Error("retained reader assembly requires authenticated capture/3");
  const { raw, ...snapshot } = splitReaderTelemetry(features).semantic;
  freezeNormalized(snapshot);
  // Freezing only the snapshot would leave replaced top-level properties or
  // mutable telemetry-restored counters able to impersonate the captured input.
  for (const [key, value] of Object.entries(features)) if (key !== "raw") freezeNormalized(value);
  Object.freeze(features);
  const identity = readerAssemblyIdentity(capture);
  const input = Object.freeze({ snapshot, identity });
  retained.set(features, input);
  return features;
}
export function retainedReaderAssemblyInput(features) {
  return retained.get(features);
}
