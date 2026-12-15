import { readFile, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { atomicWrite } from "../../compiler/storage/store.mjs";

/** Generated input keeps its compiler witness when its bytes did not change. */
export async function writeIfChanged(file, value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  try {
    if ((await readFile(file)).equals(bytes)) return false;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await mkdir(path.dirname(file), { recursive: true });
  await atomicWrite(file, bytes);
  return true;
}

/** Large generated sources are repeatable streams. Compare them with the
 * existing file before opening any output, preserving the compiler's input
 * witness on a hit without holding another whole document in memory. */
export async function writeChunksIfChanged(file, chunks, signal) {
  signal?.throwIfAborted();
  const existing = await open(file, "r").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  let same = Boolean(existing);
  if (existing)
    try {
      const buffer = Buffer.allocUnsafe(64 * 1024);
      for await (const part of chunks()) {
        signal?.throwIfAborted();
        const bytes = Buffer.isBuffer(part) ? part : Buffer.from(part);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await existing.read(
            buffer,
            0,
            Math.min(buffer.length, bytes.length - offset),
          );
          if (
            !bytesRead ||
            !buffer.subarray(0, bytesRead).equals(bytes.subarray(offset, offset + bytesRead))
          ) {
            same = false;
            break;
          }
          offset += bytesRead;
        }
        if (!same) break;
      }
      if (same) same = (await existing.read(buffer, 0, 1)).bytesRead === 0;
    } finally {
      await existing.close();
    }
  signal?.throwIfAborted();
  if (same) return false;
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, chunks(), { signal });
    signal?.throwIfAborted();
    await rename(temporary, file);
    return true;
  } finally {
    await rm(temporary, { force: true });
  }
}
