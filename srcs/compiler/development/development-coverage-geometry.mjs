import path from "node:path";
import { gunzipSync } from "node:zlib";
import { digest } from "../storage/content-identity.mjs";
import { IndexTree } from "../index/index-tree.mjs";
import { readStoredLogicalRange } from "../logical/storage/logical-range-store.mjs";
import { storeSourceCoverageGeometry } from "../source/composition/source-coverage-geometry-product.mjs";
import { storeSourceOutlineVisibility } from "../source/composition/source-outline-visibility.mjs";
import { logicalOutputEntries } from "../logical/storage/logical-output-entries.mjs";
import { ResidentCacheBudget } from "../storage/cache/resident-cache-budget.mjs";
import { withTask } from "../../platform/task-progress.mjs";
import { wrapPayload, unwrapPayload } from "../../scripts/page/payload-script.mjs";
import {
  logicalAddressFile,
  logicalAddressIndexValid,
  logicalAddressValueValid,
} from "../../src/shared/logical/logical-addresses.mjs";
import { PAYLOAD_DIRECTORY_LIMITS, payloadPackReference } from "../../src/shared/wire/payload-pack.mjs";

const documentMarker = /(<script\b(?=[^>]*\bid="airi-logical-document")[^>]*>)([^<]*)(<\/script>)/u;
const directoryMarker = /(<script\b(?=[^>]*\bid="airi-payload-directory")[^>]*>)([^<]*)(<\/script>)/u;
const outlineMarker = /<script\b(?=[^>]*\bid="airi-logical-outline")[^>]*>([^<]*)<\/script>/u;

/** Derive missing coverage metadata from a completed site's authenticated
 * resources, including members whose loose CAS copy was retired after packing.
 * No source, DSL inventory, or body renderer participates in this upgrade. */
export async function prepareDevelopmentCoverageGeometry({
  session,
  implementation,
  outlineImplementation,
  selectionKeys = [],
  outputs,
  relative,
  html,
  signal,
}) {
  const store = session.store;
  if (!html.includes('id="airi-dsl-inspection"')) return { html, resourceUpdates: {} };
  const match = documentMarker.exec(html);
  if (!match) return { html, resourceUpdates: {} };
  const manifest = JSON.parse(match[2]),
    members = manifest.sourceMembers,
    coverage = members?.coverageLayout,
    geometry = manifest.geometry,
    outlineMatch = outlineMarker.exec(html),
    outline = outlineMatch ? JSON.parse(outlineMatch[1]) : null,
    needsCoverage =
      coverage &&
      !(
        members.coverageGeometry?.base === geometry.digest &&
        members.coverageGeometry.mask === coverage.digest
      ),
    needsOutline =
      members?.selections &&
      outline &&
      Object.values(members.selections).some(
        (value) =>
          value.outlineVisibility?.rows !== outline.root.digest ||
          value.outlineVisibility.root.count !== outline.root.count,
      );
  const requested = [...new Set(selectionKeys)]
    .map((key) => {
      const value = members?.selections?.[key];
      if (!value) throw Error("开发基线没有该固定选择：" + key);
      return { key, value };
    })
    .filter(
      ({ value }) =>
        value.coverageGeometry?.base !== geometry.digest ||
        value.coverageGeometry.mask !== value.root.digest ||
        value.coverageGeometry.root.count !== geometry.count,
    );
  if (!needsCoverage && !needsOutline && !requested.length) return { html, resourceUpdates: {} };
  const directoryMatch = directoryMarker.exec(html),
    directory = directoryMatch ? JSON.parse(directoryMatch[2]) : null;
  if (directory?.index && (!logicalAddressIndexValid(directory.index) || directory.index.kind !== "payload"))
    throw Error("开发基线正文物理资源目录无效");
  const base = path.posix.dirname(relative),
    direct = new Map(directory?.direct ?? []),
    cache = new Map(),
    budget = new ResidentCacheBudget(4 * 1024 ** 2);
  const physical = async (file, hash) => {
    signal?.throwIfAborted();
    if (outputs[path.posix.join(base, file)] !== hash) throw Error("开发基线不拥有正文资源：" + file);
    const known = cache.get(hash);
    if (known) {
      known.lease.touch();
      return known.bytes;
    }
    const bytes = await store.getAuthenticated(hash);
    if (!bytes) throw Error("开发基线正文资源已失效：" + file);
    const lease = budget.claim(bytes.byteLength, () => cache.delete(hash));
    if (lease) cache.set(hash, { bytes, lease });
    return bytes;
  };
  const tree = directory?.index
    ? new IndexTree(
        {
          get: async (hash) => gunzipSync(unwrapPayload(await physical(logicalAddressFile(hash), hash))),
        },
        PAYLOAD_DIRECTORY_LIMITS,
      )
    : null;
  const published = {
    getAuthenticated: async (hash) => {
      const canonical = logicalAddressFile(hash);
      // Public loose resources are already exact locators. A packed member
      // must resolve through this page's actual immutable physical directory.
      let address = canonical;
      if (outputs[path.posix.join(base, canonical)] !== hash) {
        let located = direct.get(hash);
        if (located === undefined && tree) {
          const key = digest(hash);
          located = (await tree.getMany(directory.index.root, [key])).get(key);
        }
        address = located ?? canonical;
      }
      if (address !== canonical && !logicalAddressValueValid("payload", address))
        throw Error("开发基线正文资源地址无效");
      const packed = payloadPackReference(address);
      if (!packed) return physical(address, hash);
      const raw = unwrapPayload(await physical(packed.file, packed.location.pack)),
        { offset, bytes } = packed.location,
        payload = wrapPayload(raw.subarray(offset, offset + bytes));
      if (digest(payload) !== hash) throw Error("开发基线正文分片身份不一致");
      return payload;
    },
  };
  const resourceUpdates = {},
    roots = [];
  const include = async (product) => {
    for await (const [file, hash] of logicalOutputEntries(store, product.outputs, signal)) {
      resourceUpdates[file] = hash;
      outputs[path.posix.join(base, file)] = hash;
    }
  };
  const prepareGeometry = (coverage, detail) =>
    withTask("准备 DSL 覆盖几何", async (task) => {
      task.current(relative, detail);
      const meter = task.meter("layout", {
        unit: "排版行",
        total: geometry.count,
        closed: true,
        primary: true,
      });
      const result = await storeSourceCoverageGeometry({
        session,
        implementation,
        geometry,
        coverage,
        signal,
        read: (ref) => readStoredLogicalRange(published, ref, signal),
        onProgress: ({ completed }) => meter.set(completed),
        onCache: ({ status }) => {
          if (status === "reused") task.current(relative, "复用已完成覆盖几何");
        },
      });
      meter.set(geometry.count);
      return result.value;
    });
  if (needsCoverage) {
    const product = await prepareGeometry(coverage, "组合覆盖几何");
    members.coverageGeometry = product.coverageGeometry;
    roots.push(members.coverageGeometry.root);
    await include(product);
  }
  const prepared = new Map(
    [
      members.coverageGeometry,
      ...Object.values(members.selections ?? {}).map((value) => value.coverageGeometry),
    ]
      .filter((value) => value?.base === geometry.digest && value.root.count === geometry.count)
      .map((value) => [value.mask, value]),
  );
  for (const { key, value } of requested) {
    let ready = prepared.get(value.root.digest);
    if (!ready) {
      const product = await prepareGeometry(value.root, "组合固定选择 " + key);
      ready = product.coverageGeometry;
      prepared.set(value.root.digest, ready);
      await include(product);
    }
    value.coverageGeometry = ready;
    roots.push(ready.root);
  }
  if (needsOutline) {
    const product = await withTask("准备 DSL 目录选择", async (task) => {
      task.current(relative, "绑定目录行显隐");
      const meter = task.meter("outline", {
        unit: "目录行",
        total: outline.root.count,
        closed: true,
        primary: true,
      });
      const product = await storeSourceOutlineVisibility({
        store,
        session,
        implementation: outlineImplementation,
        outline: outline.root,
        selections: members.selections,
        signal,
        readRange: (ref) => readStoredLogicalRange(published, ref, signal),
        readIndex: async (hash) => gunzipSync(unwrapPayload(await published.getAuthenticated(hash))),
        onProgress: ({ completed }) => meter.set(completed),
      });
      meter.set(outline.root.count);
      return product;
    });
    for (const [key, value] of Object.entries(product.selections)) {
      members.selections[key].outlineVisibility = value;
      roots.push(value.root);
    }
    await include(product);
  }
  html = html.replace(
    documentMarker,
    () => match[1] + JSON.stringify(manifest).replaceAll("<", "\\u003c") + match[3],
  );
  if (directory) {
    // Only the finite declaration visible in the new inline root gets a direct
    // locator. Descendants keep the existing paged directory/canonical path.
    const visit = (ref) => {
      if (!ref.inline) {
        if (resourceUpdates[ref.file] === ref.digest) direct.set(ref.digest, ref.file);
        return;
      }
      if (ref.inline.source) visit(ref.inline.source);
      for (const child of ref.inline.children ?? []) visit(child);
    };
    for (const root of roots) visit(root);
    directory.direct = [...direct];
    html = html.replace(
      directoryMarker,
      () => directoryMatch[1] + JSON.stringify(directory) + directoryMatch[3],
    );
  }
  return { html, resourceUpdates };
}
