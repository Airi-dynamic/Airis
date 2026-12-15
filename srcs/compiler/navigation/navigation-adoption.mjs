/** CAS-to-CAS only: publication still copies to independent output inodes and
 * authenticates their bytes. Never use this helper to publish mutable dist. */
import { linkSync, readFileSync, copyFileSync, renameSync, mkdirSync, rmSync, constants } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { digest } from "../storage/content-identity.mjs";
import { ContentStore } from "../content/content-store-host.mjs";
export function adoptNavigationBatch(sourceRoot, targetRoot, hashes) {
  if (typeof targetRoot !== "string" || !path.isAbsolute(targetRoot))
    throw Error("invalid navigation CAS target");
  const source = new ContentStore(sourceRoot),
    target = new ContentStore(targetRoot);
  return hashes.map((hash) => {
    const from = source.file(hash),
      to = target.file(hash);
    try {
      // The overwhelmingly common compiler-cold case needs just one syscall,
      // not a failed read/Promise callback followed by a separate link request.
      linkSync(from, to);
      return true;
    } catch (error) {
      if (!["EEXIST", "EXDEV", "ENOENT"].includes(error.code)) throw error;
    }
    try {
      if (digest(readFileSync(to)) === hash) return false;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    // A stale/broken target must be replaced atomically, never edited through
    // its possibly shared source inode. EXDEV also uses this owned copy path.
    const temporary = to + "." + process.pid + "." + randomUUID() + ".tmp";
    let copied = false;
    try {
      mkdirSync(path.dirname(to), { recursive: true });
      copyFileSync(from, temporary, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      copied = true;
      renameSync(temporary, to);
      copied = false;
      return true;
    } finally {
      if (copied) rmSync(temporary, { force: true });
    }
  });
}
