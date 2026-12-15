import { keyOf } from "../../storage/content-identity.mjs";
import { nativeProgramStorageValid } from "../../storage/native/native-program-storage.mjs";

export const nativeLogicalProgramUnavailable = () =>
  Object.assign(Error("Native logical program is unavailable"), {
    code: "NATIVE_LOGICAL_PROGRAM_UNAVAILABLE",
  });

export async function readNativeLogicalProgram(store, reference, signal) {
  signal?.throwIfAborted();
  const bytes = await store.get(reference.body);
  if (!bytes) throw nativeLogicalProgramUnavailable();
  const value = JSON.parse(bytes);
  if (
    value.version !== 1 ||
    value.kind !== "native-logical-program" ||
    value.nodes.count !== reference.nodes ||
    value.root !== reference.nodes - 1 ||
    (reference.storage !== undefined &&
      (!nativeProgramStorageValid(reference.storage, reference.body) ||
        reference.storage.logical !== keyOf(value.resources)))
  )
    throw nativeLogicalProgramUnavailable();
  return value;
}
