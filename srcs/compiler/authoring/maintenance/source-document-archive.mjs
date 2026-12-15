/** Explicit retirement of a tutorial, retaining its complete authored generation. */
import path from "node:path";
import { readFile, lstat } from "node:fs/promises";
import { canonical, digest } from "../../storage/content-identity.mjs";

import { parseSourceMetadata } from "../../source/metadata/source-metadata.mjs";

export async function validateSourceDocumentArchives(root, metadata) {
  const records = new Map();
  for (const [ref, retired] of Object.entries(metadata.retiredReferences ?? {})) {
    const archive = retired.retirement.documentArchive;
    if (!archive) continue;
    if (
      !/^[a-f0-9]{64}$/u.test(archive.digest) ||
      archive.path !== `config/source-archives/${archive.digest}.json`
    )
      throw Error("invalid source document archive location");
    let value = records.get(archive.path);
    if (!value) {
      const file = path.join(root, archive.path),
        stat = await lstat(file);
      // Frozen command inputs may lease a parent directory from an authenticated
      // immutable base. The archive file itself must not be a symlink; its exact
      // content address below remains mandatory under either physical layout.
      if (!stat.isFile() || stat.isSymbolicLink())
        throw Error("source document archive must be a regular workspace file");
      const bytes = await readFile(file, "utf8");
      if (digest(bytes) !== archive.digest) throw Error("source document archive digest mismatch");
      value = JSON.parse(bytes);
      if (
        value.version !== 1 ||
        digest(value.markdown) !== value.markdownDigest ||
        digest(value.metadata) !== value.metadataDigest
      )
        throw Error("source document archive generation mismatch");
      records.set(archive.path, value);
    }
    const old = parseSourceMetadata(value.metadata, { root }).references[ref];
    if (canonical(old) !== canonical(retired.entry))
      throw Error("source document archive reference mismatch");
  }
  return [...records.keys()];
}
