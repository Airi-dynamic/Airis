import { packPostings } from "./postings/search-postings-codec.mjs";

/** Keep only one small encoded batch alive while the immutable pack sink
 * applies backpressure. Encoding time is nested within packing wall time. */
export function* encodedTermRows(ordered, { onWork, batchSize = 1024 } = {}) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw Error("invalid posting encoding batch size");
  let encodingMs = 0,
    encoded = 0;
  try {
    for (let offset = 0; offset < ordered.length; offset += batchSize) {
      const started = performance.now(),
        rows = [];
      for (let i = offset; i < Math.min(offset + batchSize, ordered.length); i++) {
        const [key, ids] = ordered.at(i);
        rows.push([key, packPostings(ids), ids.length]);
      }
      encodingMs += performance.now() - started;
      encoded += rows.length;
      yield* rows;
    }
  } finally {
    onWork?.({ searchPostingsEncodingMs: encodingMs, searchEncodedTerms: encoded });
  }
}
