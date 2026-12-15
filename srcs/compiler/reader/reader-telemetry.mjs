/** Execution/reuse observations are retained evidence, not semantic answers.
 * Explicit allowlist: unknown fields still participate in semantic identity. */
const fields = new Set([
  "cache",
  "completeCache",
  "rawReplay",
  "entryReplay",
  "originalEntryReplay",
  "normalizedEntryWork",
  "originalNormalizedEntryWork",
  "normalizedProjectionWork",
  "originalNormalizedProjectionWork",
]);
export function splitReaderTelemetry(features) {
  const semantic = { ...features },
    observed = {};
  for (const key of fields)
    if (Object.hasOwn(semantic, key)) {
      observed[key] = semantic[key];
      delete semantic[key];
    }
  const counterFields = {};
  if (
    semantic.counters &&
    typeof semantic.counters === "object" &&
    !Array.isArray(semantic.counters) &&
    Object.hasOwn(semantic.counters, "responseEvidence")
  ) {
    const { responseEvidence, ...counters } = semantic.counters;
    counterFields.responseEvidence = responseEvidence;
    semantic.counters = counters;
  }
  return { semantic, telemetry: { schema: "ReaderRuntimeTelemetry/1", fields: observed, counterFields } };
}
export function restoreReaderTelemetry(semantic, telemetry) {
  const plain = (v) => v && typeof v === "object" && !Array.isArray(v);
  if (
    telemetry?.schema !== "ReaderRuntimeTelemetry/1" ||
    !plain(telemetry.fields) ||
    !plain(telemetry.counterFields) ||
    Object.keys(telemetry).sort().join() !== "counterFields,fields,schema" ||
    Object.keys(telemetry.fields).some((key) => !fields.has(key) || Object.hasOwn(semantic, key)) ||
    Object.keys(telemetry.counterFields).some(
      (key) => key !== "responseEvidence" || Object.hasOwn(semantic.counters ?? {}, key),
    )
  )
    throw Error("invalid reader runtime telemetry");
  const features = { ...semantic, ...telemetry.fields };
  if (Object.keys(telemetry.counterFields).length) {
    if (!plain(semantic.counters)) throw Error("reader telemetry has no matching counters");
    features.counters = { ...semantic.counters, ...telemetry.counterFields };
  }
  return features;
}
/** Only a verified capture/3 producer may separate runtime evidence. Old
 * capture roots still include everything and must retain their full identity. */
export function readerSemanticCaptureDescriptor(descriptor) {
  if (descriptor?.abi !== "airi-reader-capture/3") return descriptor;
  const { telemetry, ...semantic } = descriptor;
  if (!telemetry) throw Error("reader capture has no retained runtime evidence");
  return semantic;
}
