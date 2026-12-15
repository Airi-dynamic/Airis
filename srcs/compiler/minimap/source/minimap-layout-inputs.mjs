import { unwrapPayload, wrapPayload } from "../../../scripts/page/payload-script.mjs";

// Preserve the existing shard identity; these are transport bundles, not new
// authoring or layout units. A page uses the same inputs at every width/size.
export async function prepareLayoutInputs(html, session, emit) {
  const digests = [
    ...new Set([...html.matchAll(/\bdata-shard-digest=["']([a-f0-9]{64})["']/g)].map((match) => match[1])),
  ];
  if (!digests.length) return undefined;
  const packs = [];
  let parts = [],
    entries = [],
    size = 0,
    total = 0;
  async function flush() {
    if (!entries.length) return;
    const bytes = Buffer.concat(parts),
      digest = await session.store.put(bytes),
      script = wrapPayload(bytes),
      offlineDigest = await session.store.put(script);
    await emit(bytes, digest);
    await emit(script, offlineDigest);
    packs.push({
      file: "reading-map/" + digest + ".bin",
      digest,
      bytes: size,
      offline: { file: "reading-map/" + offlineDigest + ".bin", digest: offlineDigest },
      entries,
    });
    parts = [];
    entries = [];
    size = 0;
  }
  for (const digest of digests) {
    const source = await session.store.get(digest);
    if (!source) throw Error("Missing minimap layout input " + digest);
    const bytes = unwrapPayload(source);
    if (size && size + bytes.length > 2 * 1024 * 1024) await flush();
    entries.push([digest, size, bytes.length]);
    parts.push(bytes);
    size += bytes.length;
    total += bytes.length;
  }
  await flush();
  return { version: 1, bytes: total, packs };
}
