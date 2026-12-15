/** Versioned Go download archives may share bytes; module source trees stay private. */
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, lstat, readFile, realpath, link, rename, unlink } from "node:fs/promises";
import { acquireMaintenance } from "../../storage/cache/storage-lifecycle.mjs";
import { fileStamp } from "../../storage/dependencies/file-stamp.mjs";

const missing = (error) => {
  if (error.code === "ENOENT") return null;
  throw error;
};
const names = async (root) =>
  (
    await readdir(root, { withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    })
  ).filter((entry) => entry.isDirectory());
const hashFile = async (file) => {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest("hex");
};

export async function compactGoDownloads(symbols, { budgetMs = 30000 } = {}) {
  const base = path.join(symbols, "go-modules");
  if (!(await lstat(base).catch(missing))) return { status: "absent", linked: 0, allocatedBytes: 0 };
  if ((await realpath(base)) !== base) throw Error("redirected Go module cache");
  const release = await acquireMaintenance(symbols);
  const result = { status: "complete", scanned: 0, linked: 0, allocatedBytes: 0 };
  const deadline = performance.now() + budgetMs,
    originals = new Map();
  try {
    async function visit(directory, download) {
      if (performance.now() >= deadline) {
        result.status = "partial";
        return;
      }
      if ((await realpath(directory)) !== directory) throw Error("redirected Go download directory");
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (performance.now() >= deadline) {
          result.status = "partial";
          break;
        }
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          await visit(file, download);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith(".zip") || path.basename(directory) !== "@v") continue;
        const before = await lstat(file, { bigint: true }).catch(missing);
        if (!before?.isFile() || before.uid !== BigInt(process.getuid()) || before.size < 1024n * 1024n)
          continue;
        result.scanned++;
        const checksumFile = file + "hash",
          checksumInfo = await lstat(checksumFile).catch(missing);
        if (
          !checksumInfo?.isFile() ||
          checksumInfo.size > 1024 ||
          (await realpath(checksumFile)) !== checksumFile
        )
          continue;
        const checksum = await readFile(checksumFile, "utf8");
        if (!/^h1:[A-Za-z0-9+/]{43}=\s*$/u.test(checksum)) continue;
        const key = [
          path.relative(download, file),
          before.size,
          before.mode,
          before.uid,
          before.gid,
          checksum,
        ].join(":");
        let original = originals.get(key);
        if (!original) {
          originals.set(key, { file, info: before });
          continue;
        }
        const source = await lstat(original.file, { bigint: true }).catch(missing);
        if (!source?.isFile() || source.dev !== before.dev) continue;
        if (source.ino === before.ino) continue;
        if (fileStamp(source) !== fileStamp(original.info)) {
          originals.delete(key);
          continue;
        }
        original.hash ??= await hashFile(original.file);
        if ((await hashFile(file)) !== original.hash) continue;
        if (
          fileStamp(await lstat(file, { bigint: true })) !== fileStamp(before) ||
          fileStamp(await lstat(original.file, { bigint: true })) !== fileStamp(source)
        )
          continue;
        const temporary = file + ".gc-" + randomUUID();
        try {
          await link(original.file, temporary);
          const held = await lstat(temporary, { bigint: true });
          const after = await lstat(original.file, { bigint: true });
          // Creating our link changes ctime/nlink; content identity, mode and
          // inode must remain the ones authenticated above. Never chmod a shared inode.
          if (
            held.ino !== source.ino ||
            held.dev !== source.dev ||
            held.size !== source.size ||
            after.mtimeNs !== source.mtimeNs ||
            after.mode !== source.mode ||
            fileStamp(await lstat(file, { bigint: true })) !== fileStamp(before)
          )
            continue;
          await rename(temporary, file);
          original.info = await lstat(original.file, { bigint: true });
          result.linked++;
          if (before.nlink === 1n) result.allocatedBytes += Number(before.blocks) * 512;
        } finally {
          await unlink(temporary).catch(missing);
        }
      }
    }
    for (const project of await names(base)) {
      if (!/^[a-f0-9]{64}$/u.test(project.name)) continue;
      for (const context of await names(path.join(base, project.name))) {
        if (!/^[a-f0-9]{64}$/u.test(context.name)) continue;
        const download = path.join(base, project.name, context.name, "cache/download");
        if (!(await lstat(download).catch(missing))) continue;
        await visit(download, download);
        if (result.status === "partial") return result;
      }
    }
    return result;
  } finally {
    await release();
  }
}
