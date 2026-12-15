import { stat } from "node:fs/promises";
import { readSemanticBlock, isSemanticDocument } from "./semantic-block-ir.mjs";
const certificates = new Map(),
  MAX_CERTIFICATES = 32768;
const fingerprint = (s) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
const invalid = (reference, message, stage = "read") =>
  Object.assign(Error(message), { code: "SEMANTIC_BLOCK_INVALID", stage, unitBody: reference?.body });
/** One bounded raw-body proof shared by directory admission and complete IR
 * consumers. Native certificates include dimensions; flags in input grant nothing. */
export async function verifySemanticBlock(store, reference, { signal } = {}) {
  signal?.throwIfAborted();
  if (!isSemanticDocument({ version: 2, parts: [reference] }))
    throw invalid(reference, "invalid semantic block reference", "reference");
  if (typeof store.file !== "function") {
    await readSemanticBlock(store, reference);
    return { reads: 1, bytes: reference.utf8Bytes };
  }
  const file = store.file(reference.body);
  let before;
  try {
    before = fingerprint(await stat(file, { bigint: true }));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    throw invalid(reference, "missing semantic block");
  }
  const key = file + ":" + before,
    known = certificates.get(key);
  if (known) {
    if (known.utf8Bytes !== reference.utf8Bytes || known.utf16Length !== reference.utf16Length)
      throw invalid(reference, "semantic block dimensions differ from authenticated bytes", "reference");
    signal?.throwIfAborted();
    return { reads: 0, bytes: 0 };
  }
  try {
    await readSemanticBlock(store, reference);
  } catch (error) {
    if (error.code === "SEMANTIC_BLOCK_INVALID") {
      error.stage = "read";
      error.unitBody = reference.body;
    }
    throw error;
  }
  signal?.throwIfAborted();
  let after;
  try {
    after = fingerprint(await stat(file, { bigint: true }));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    throw invalid(reference, "semantic block vanished during admission");
  }
  if (after !== before) throw invalid(reference, "semantic block changed during admission");
  if (certificates.size >= MAX_CERTIFICATES) certificates.delete(certificates.keys().next().value);
  certificates.set(key, { utf8Bytes: reference.utf8Bytes, utf16Length: reference.utf16Length });
  return { reads: 1, bytes: reference.utf8Bytes };
}
