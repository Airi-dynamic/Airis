/** Portable byte inputs for frozen generated sources and installed headers.
 * The archive supplies source objects, never a semantic index or its proofs. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import { digest } from "../../storage/content-identity.mjs";
import { relativePath, hash as validateHash } from "../../symbols/symbols-contract.mjs";

const unzip = promisify(gunzip);
export function sourceInputReader({ root, store, archive }) {
  let contents;
  const loadArchive = async () => {
    if (!archive) return null;
    relativePath(archive.path, "source input archive");
    validateHash(archive.sha256);
    if (!archive.path.startsWith("assets/symbol-dependencies/"))
      throw Error("source input archive must be a declared dependency asset");
    const bytes = await readFile(path.join(root, archive.path));
    if (digest(bytes) !== archive.sha256) throw Error("source input archive digest mismatch");
    const value = JSON.parse(await unzip(bytes, { maxOutputLength: 64 * 1024 ** 2 }));
    if (
      value.kind !== "frozen-source-object-inputs/1" ||
      !value.objects ||
      typeof value.objects !== "object" ||
      Array.isArray(value.objects)
    )
      throw Error("invalid source input archive");
    return value.objects;
  };
  return async (hash) => {
    const existing = await store.get(hash);
    if (existing) return existing;
    const objects = await (contents ??= loadArchive());
    if (!objects || typeof objects[hash] !== "string") return null;
    const bytes = Buffer.from(objects[hash], "base64");
    if (digest(bytes) !== hash) throw Error("source input archive object digest mismatch: " + hash);
    await store.put(bytes);
    return bytes;
  };
}
