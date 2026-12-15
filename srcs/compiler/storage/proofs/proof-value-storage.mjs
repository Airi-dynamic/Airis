/** Physical encoding only. Keys, seals, sizes in recipes and content hashes
 * always describe the original value. Short, incompressible and already
 * gzipped rows stay directly readable without a decompressor. */
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { ProofIntegrityError } from "./proof-integrity.mjs";
const options = { params: { [constants.ZSTD_c_compressionLevel]: 1 } };
const limit = 128 * 1024 * 1024;
export function encodeProof(bytes) {
  if (bytes.length >= 3800 && bytes.length <= limit && !(bytes[0] === 31 && bytes[1] === 139)) {
    const value = zstdCompressSync(bytes, options);
    if (value.length + 256 < bytes.length) return { value, raw_bytes: bytes.length };
  }
  return { value: bytes, raw_bytes: null };
}
export function decodeProof(row) {
  if (row.raw_bytes == null) return Buffer.from(row.value.buffer, row.value.byteOffset, row.value.byteLength);
  const n = row.raw_bytes;
  if (!Number.isSafeInteger(n) || n <= row.value.length || n > limit)
    throw new ProofIntegrityError("invalid proof encoding size");
  let bytes;
  try {
    bytes = zstdDecompressSync(row.value, { maxOutputLength: n });
  } catch {
    throw new ProofIntegrityError("damaged compressed proof");
  }
  if (bytes.length !== n) throw new ProofIntegrityError("wrong decompressed proof size");
  return bytes;
}
export const hasPackedValues = (db) =>
  db
    .prepare("PRAGMA table_info(proof_objects)")
    .all()
    .some((row) => row.name === "raw_bytes");
export const proofSchema = (packed) => `
        CREATE TABLE IF NOT EXISTS proof_objects (
          id INTEGER PRIMARY KEY,
          kind TEXT NOT NULL CHECK(kind IN ('objects','nodes')), key TEXT NOT NULL,
          content_hash TEXT NOT NULL, ${packed ? "payload BLOB NOT NULL, raw_bytes INTEGER" : "value BLOB NOT NULL"}, UNIQUE(kind,key)
        );
        CREATE TRIGGER IF NOT EXISTS proof_objects_no_update BEFORE UPDATE ON proof_objects
          BEGIN SELECT RAISE(ABORT,'immutable proof cannot be overwritten'); END;
        CREATE TRIGGER IF NOT EXISTS proof_objects_no_delete BEFORE DELETE ON proof_objects
          BEGIN SELECT RAISE(ABORT,'proof retirement requires explicit maintenance'); END;
`;
