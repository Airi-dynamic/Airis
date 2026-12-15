/** Attach immutable navigation contexts at the delivery boundary. The render
 * artifact remains independent of a pack layout; every reader recovery pointer
 * still describes exactly the HTML which is ultimately published. */
import path from "node:path";
import { canonical } from "../../storage/content-identity.mjs";
import { navigationRecordRoots, navigationRecordAttribute } from "./navigation-record-markup.mjs";
import { outputPath } from "../../output/output-path.mjs";
import { canonicalPageHtml, computePageVersion } from "../../../scripts/page/page-version.mjs";
import { parseInlineJson } from "../../../src/shared/wire/inline-payload.mjs";

const baseAttribute = /\sdata-symbol-base\s*=\s*(?:"[^"]*"|'[^']*')/iu;
const script = new RegExp("<script\\b[^>]*" + baseAttribute.source + "[^>]*>", "giu");
const attribute = /\sdata-symbol-records\s*=\s*("[^"]*"|'[^']*')/iu;
const unescapeAttribute = (value) =>
  value
    .replaceAll("&quot;", '"')
    .replaceAll("&#34;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
const legacyAttribute = /\sdata-symbol-contexts\s*=\s*("[^"]*"|'[^']*')/iu;
const work = () => ({
  navigationPackPagesChanged: 0,
  navigationPackPagesReused: 0,
  navigationPackPageBytes: 0,
});

async function required(store, hash) {
  const bytes = await store.get(hash);
  if (!bytes)
    throw Object.assign(Error("missing/corrupt page delivery object: " + hash), {
      code: "PAGE_DELIVERY_OBJECT_UNAVAILABLE",
    });
  return bytes;
}

export async function attachPageNavigationRecords({ store, relative, outputs, search, roots = [] }) {
  outputPath("/navigation-pack-page", relative);
  const refs = navigationRecordRoots(roots),
    counts = work(),
    hash = outputs[relative];
  if (!hash) throw Error("missing navigation page output: " + relative);
  const original = (await required(store, hash)).toString("utf8");
  let found = 0,
    changed = false;
  let html = original.replace(script, (tag) => {
    found++;
    const existing = attribute.exec(tag);
    const old = existing
      ? navigationRecordRoots(parseInlineJson(unescapeAttribute(existing[1].slice(1, -1))))
      : null;
    const records =
      refs.length && existing && canonical(old) === canonical(refs)
        ? existing[0]
        : navigationRecordAttribute(refs);
    // Use the same slot as direct rendering, between the base and comments.
    // Attribute order is observable in the content-addressed page snapshot.
    const rebound = tag
      .replace(attribute, "")
      .replace(legacyAttribute, "")
      .replace(baseAttribute, (base) => base + records);
    changed ||= rebound !== tag;
    return rebound;
  });
  if (found > 1 || (!found && refs.length))
    throw Error("navigation pack page needs one reader bootstrap: " + relative);
  if (!changed) {
    counts.navigationPackPagesReused++;
    return { outputs, search, ...counts };
  }
  const rebound = await rebindPageDelivery({ store, relative, outputs, original, html });
  const next = rebound.outputs;
  html = rebound.html;
  counts.navigationPackPagesChanged++;
  counts.navigationPackPageBytes = Buffer.byteLength(html);
  return {
    outputs: Object.freeze(next),
    search: search ? { ...search, version: rebound.version } : search,
    ...counts,
  };
}

/** Rebind a derived page through the same authenticated recovery envelope.
 * Payload/navigation products are retained; only changed resources and the
 * canonical page snapshot receive new identities. */
export async function rebindPageDelivery({ outputs, ...options }) {
  const rebound = await preparePageDeliveryRebind({ ...options, outputs });
  const next = { ...outputs };
  for (const name of rebound.removed) delete next[name];
  Object.assign(next, rebound.outputs);
  return { outputs: next, html: rebound.html, version: rebound.version };
}

/** A frontend generation owns one output map for many pages. Return this
 * page's authenticated delivery delta so that host can apply it without
 * copying every other page's payload entries for each HTML update. */
export async function preparePageDeliveryRebind({
  store,
  relative,
  outputs,
  original,
  html,
  runtime,
  fonts,
  resourceUpdates = {},
}) {
  const snapshot = canonicalPageHtml(html);
  const directory = path.posix.dirname(relative);
  const placed = (name) => {
    const result = path.posix.join(directory, name);
    outputPath("/navigation-pack-page", result);
    return result;
  };
  const currentName = /<html\b[^>]*\bdata-page-current="([^"]+)"/iu.exec(original)?.[1];
  if (!currentName || currentName !== path.posix.basename(relative) + ".current.json")
    throw Error("invalid page delivery pointer: " + relative);
  const currentFile = placed(currentName),
    current = JSON.parse(await required(store, outputs[currentFile]));
  const descriptorFile = placed(current.delivery?.file ?? "");
  if (current.version !== 1 || outputs[descriptorFile] !== current.delivery?.digest)
    throw Error("unowned page delivery descriptor: " + relative);
  const descriptor = JSON.parse(await required(store, current.delivery.digest));
  const snapshotFile = placed(descriptor.snapshot?.file ?? "");
  const oldVersion = computePageVersion(original);
  if (
    descriptor.version !== 1 ||
    descriptor.pageVersion !== oldVersion ||
    current.pageVersion !== oldVersion ||
    descriptor.snapshot?.digest !== oldVersion ||
    outputs[snapshotFile] !== descriptor.snapshot.digest
  )
    throw Error("page delivery snapshot differs from HTML: " + relative);
  const next = {};
  const snapshotHash = await store.put(snapshot);
  html = snapshot.replace(' data-page-version=""', ` data-page-version="${snapshotHash}"`);
  const snapshotName = "content-shards/" + snapshotHash + ".bin";
  const resources = { ...descriptor.resources };
  delete resources[descriptor.snapshot.file];
  resources[snapshotName] = snapshotHash;
  for (const [file, hash] of Object.entries(resourceUpdates)) {
    if (hash === null) delete resources[file];
    else resources[file] = hash;
  }
  const nextDescriptor = {
    ...descriptor,
    ...(runtime ? { runtime } : {}),
    ...(fonts ? { fonts } : {}),
    pageVersion: snapshotHash,
    snapshot: { file: snapshotName, digest: snapshotHash },
    resources,
  };
  const nextDescriptorHash = await store.put(canonical(nextDescriptor));
  const nextDescriptorName = "content-shards/" + nextDescriptorHash + ".bin";
  const nextCurrent = {
    ...current,
    pageVersion: nextDescriptor.pageVersion,
    delivery: { file: nextDescriptorName, digest: nextDescriptorHash },
  };
  next[placed(snapshotName)] = snapshotHash;
  next[placed(nextDescriptorName)] = nextDescriptorHash;
  next[currentFile] = await store.put(JSON.stringify(nextCurrent));
  next[relative] = await store.put(html);
  return { outputs: next, removed: [descriptorFile, snapshotFile], html, version: snapshotHash };
}
