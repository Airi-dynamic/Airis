import { CompilerSession } from "../../storage/storage-access.mjs";

/** Keep HTTP search bytes and addresses stable. Classic-script mirrors let a
 * file:// page read the same bytes without fetch or a local server. The normal
 * output manifest owns these files, including partial builds. HTTP delivery
 * projects only the original addressed payloads from this complete tree. */
export async function searchFileMirrors(outputs, indexFile, cacheRoot, signal) {
  const session = new CompilerSession(cacheRoot);
  const mirrors = {};
  for (const [file, hash] of Object.entries(outputs)) {
    if (
      file !== indexFile &&
      !/^search-assets\/[a-f0-9]{64}\.bin$/.test(file) &&
      !/^search-release-[a-f0-9]{64}\.json$/.test(file)
    )
      continue;
    signal?.throwIfAborted();
    const node = await session.node(
      "search-file-mirror",
      1,
      {},
      [hash],
      async () => {
        const bytes = await session.store.get(hash);
        if (!bytes) throw Error(`missing search resource: ${file}`);
        signal?.throwIfAborted();
        return { hash: await session.store.put(`airiPayload("${bytes.toString("base64")}")\n`) };
      },
      {
        signal,
        verify: (value) => /^[a-f0-9]{64}$/.test(value?.hash),
        restore: (value) => session.store.has(value.hash),
      },
    );
    mirrors[`${file}.js`] = node.value.hash;
  }
  return mirrors;
}
