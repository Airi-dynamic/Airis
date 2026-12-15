import { keyOf } from "../../storage/content-identity.mjs";

const unavailable = () =>
  Object.assign(Error("Native source program is unavailable"), {
    code: "NATIVE_SOURCE_PROGRAM_UNAVAILABLE",
  });

export async function readNativeSourceProgram(store, reference, signal) {
  signal?.throwIfAborted();
  const bytes = await store.get(reference.body);
  if (!bytes) throw unavailable();
  const value = JSON.parse(bytes);
  if (value.version !== 1 || value.kind !== "native-source-program") throw unavailable();
  if (reference.locator) {
    const result = await store.get(reference.locator.result);
    if (!result) throw unavailable();
    if (
      JSON.parse(result).body !== reference.body ||
      reference.locator.key !==
        keyOf("compiler-node/v1", "native-source-program", 1, { input: value.input, source: value.source }, [
          value.implementation,
        ])
    )
      throw Error("Native source completion differs from its content product");
  }
  return value;
}

export const nativeSourceProgramInput = (document, analysisKey) =>
  keyOf("native-source-program/1", document, analysisKey);
