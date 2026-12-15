import { gunzipSync } from "node:zlib";
import { currentObservation } from "../../../platform/task-progress.mjs";
import { fileURLToPath } from "node:url";
import { semanticModuleClosure } from "../../semantic/evidence/semantic-module-closure.mjs";
import { keyOf, digest } from "../../storage/content-identity.mjs";
import { IndexTree } from "../../index/index-tree.mjs";
import { closedContributionDirectory } from "../../article/catalog/closed-contribution-directory.mjs";
import {
  readStoredLogicalRange,
  storeLogicalRangeEntries,
} from "../../logical/storage/logical-range-store.mjs";
import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { encodeLogicalAddressPayload } from "../../logical/composition/logical-address-codec.mjs";
import {
  logicalAddressFile,
  logicalAddressLimitsFor,
} from "../../../src/shared/logical/logical-addresses.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { logicalMountGroupRows } from "../../logical/composition/logical-mount-groups.mjs";
import { physicalReadingPlacement } from "../physical-reading-placement.mjs";
import { DistinctKeySpool } from "../../storage/distinct-key-spool.mjs";
import { stageReadingScopes } from "./content-reading-scope-reuse.mjs";

/** Native components retain their complete resource closure. Ordinary rows
 * already carry compiled recipes and direct member addresses; they no longer
 * need a second per-row product for discovering the same nodes at runtime. */
export async function prepareContentReadingGroups({
  store,
  products,
  mountGroups,
  payloads,
  previousProduct,
  signal,
}) {
  if (!products?.source && !products?.composition) return { groups: mountGroups };
  const progress = currentObservation();
  const groupsSeen = progress?.meter("mountGroups", { unit: "读取组件组" });
  const placed = progress?.meter("scopes", { unit: "阅读范围" });
  const closure = await semanticModuleClosure(["srcs/compiler/content/reading/content-reading-groups.mjs"], {
      root: fileURLToPath(new URL("../../../../", import.meta.url)),
      packageLocks: ["srcs/package-lock.json"],
    }),
    readingImplementation = keyOf(
      "physical-reading-groups/2",
      closure.identity,
      process.version,
      process.versions.v8,
      process.versions.zlib,
    ),
    read = (ref) => readStoredLogicalRange(store, ref, signal),
    json = async (body) => {
      signal?.throwIfAborted();
      const bytes = await store.get(body);
      if (!bytes)
        throw Object.assign(Error("Completed reading source is unavailable"), {
          code: "PAGE_PAYLOADS_UNAVAILABLE",
        });
      return JSON.parse(bytes);
    },
    source = products.source ? await json(products.source) : null,
    composition = products.composition ? await json(products.composition) : null,
    document = composition?.document ?? source?.content?.document,
    manifest = document?.manifest ? await json(document.manifest) : null,
    place = physicalReadingPlacement(store, manifest, signal),
    placeFlow = physicalReadingPlacement(store, manifest, signal, "flow"),
    sources = async function* () {
      if (source) yield source;
      if (composition?.placedSources)
        for await (const { value } of logicalRangeRows(composition.placedSources, read, { signal }))
          yield await json(value.body);
    },
    covered = new DistinctKeySpool(store.root, signal),
    scopes = await stageReadingScopes(store, payloads.database, previousProduct?.scopes, signal),
    pendingScopes = [],
    flushScopes = async () => {
      const placements = place
          ? await place.many(pendingScopes.map(({ local }) => local.content))
          : new Map(),
        flows = placeFlow ? await placeFlow.many(pendingScopes.map(({ local }) => local.flow)) : new Map();
      for (const { document, local, contribution } of pendingScopes) {
        const placement = placements.get(local.content?.digest),
          flowPlacement = flows.get(local.flow?.digest);
        scopes.append({
          document,
          root: local.root,
          ...(contribution ? { contribution } : {}),
          ...(placement ? { placement } : {}),
          ...(flowPlacement ? { flowPlacement } : {}),
        });
      }
      placed?.add(pendingScopes.length);
      pendingScopes.length = 0;
    },
    includeScope = async (document, local, contribution) => {
      if (!(await covered.claim(document))) return null;
      pendingScopes.push({ document, local, contribution });
      if (pendingScopes.length >= 128) await flushScopes();
    },
    owner = async (group, root, local) => {
      if (root.key === group.key) return root;
      const tree = new IndexTree(
        {
          get: async (hash) => {
            const bytes = await store.get(hash);
            if (!bytes) throw Error("Native component body page is unavailable");
            return gunzipSync(unwrapPayload(bytes));
          },
        },
        logicalAddressLimitsFor(local.bodies.root),
      );
      for await (const { value } of logicalRangeRows(local.layout, read, { signal })) {
        if (value.key !== group.key) continue;
        if (typeof value.node !== "string") return value.node;
        const key = digest(value.node),
          location = (await tree.getMany(local.bodies.root, [key])).get(key);
        if (typeof location === "string") {
          const bytes = await store.get(location);
          if (!bytes) throw Error("Native component descriptor is unavailable");
          return JSON.parse(gunzipSync(unwrapPayload(bytes)));
        }
        if (Array.isArray(location)) {
          const [body, slot, count] = location;
          for await (const { value } of logicalRangeRows(
            { file: logicalAddressFile(body), digest: body, count, extent: count },
            read,
            { from: slot, to: slot + 1, signal },
          ))
            return JSON.parse(value);
        }
      }
      throw Error("Native mount group has no reading owner");
    };
  try {
    const database = payloads.database;
    database.exec(
      "CREATE TEMP TABLE previous_reading_groups(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID; " +
        "CREATE TEMP TABLE current_reading_groups(ordinal INTEGER PRIMARY KEY,value TEXT NOT NULL)",
    );
    const putOld = database.prepare("INSERT INTO previous_reading_groups VALUES(?,?)"),
      getOld = database.prepare("SELECT value FROM previous_reading_groups WHERE key=?"),
      putGroup = database.prepare("INSERT INTO current_reading_groups(value) VALUES(?)");
    if (previousProduct?.groups)
      for await (const { value } of logicalRangeRows(previousProduct.groups, read, { signal }))
        putOld.run(value.key, JSON.stringify(value));
    for await (const group of logicalMountGroupRows(store, mountGroups, signal)) {
      groupsSeen?.add(1);
      const prior = getOld.get(group.key),
        old = prior && JSON.parse(prior.value),
        oldScope = old && group.document && scopes.document(group.document);
      if (
        old &&
        group.root === old.root &&
        group.document === old.document &&
        keyOf(group.outputs) === keyOf(old.outputs) &&
        (!group.document || oldScope)
      ) {
        if (oldScope)
          await includeScope(group.document, {
            root: oldScope.root,
            content: oldScope.placement?.content,
            flow: oldScope.flowPlacement?.content,
          });
        putGroup.run(JSON.stringify(group));
        continue;
      }
      const bytes = await store.get(group.root);
      if (!bytes) throw Error("Native component root is unavailable");
      const root = JSON.parse(gunzipSync(unwrapPayload(bytes)));
      let local;
      if (group.document) {
        const wire = await store.get(group.document);
        if (!wire) throw Error("Native component scope is unavailable");
        local = JSON.parse(gunzipSync(unwrapPayload(wire)));
      }
      const selected = local ? await owner(group, root, local) : root;
      // The native product may also contain complete paragraphs. Their
      // compiled recipe has the same closure, without this legacy descriptor.
      if (!selected.component && selected.presentation?.mount !== "component") continue;
      if (group.document) {
        await includeScope(group.document, local);
      }
      putGroup.run(JSON.stringify(group));
    }
    for await (const source of sources())
      for await (const entry of closedContributionDirectory(store, signal).rows(source.contributions)) {
        const old = scopes.contribution(entry.body);
        if (old) {
          payloads.includeOutput(logicalAddressFile(old.document), old.document);
          await includeScope(
            old.document,
            {
              root: old.root,
              content: old.placement?.content,
              flow: old.flowPlacement?.content,
            },
            entry.body,
          );
          continue;
        }
        const product = await json(entry.body),
          document = product.content?.document;
        if (!document || document.mountGroups?.count) continue;
        const local = await json(document.manifest);
        if (local.version !== 2 || (local.layout.count <= 1 && !local.content.count)) continue;
        // One closed scope supplies local shard ordinals to all of its rows.
        // No row traverses native children or emits a discovery resource set.
        const scope = await store.put(encodeLogicalAddressPayload(JSON.stringify(local)));
        payloads.includeOutput(logicalAddressFile(scope), scope);
        await includeScope(scope, local, entry.body);
      }
    await flushScopes();
    const findScope = database.prepare("SELECT value FROM current_reading_scopes WHERE document=?"),
      groups = await storeLogicalRangeEntries(
        store,
        (function* () {
          for (const row of database
            .prepare("SELECT value FROM current_reading_groups ORDER BY ordinal")
            .iterate()) {
            const group = JSON.parse(row.value),
              scope = group.document && findScope.get(group.document),
              placed = scope && JSON.parse(scope.value);
            yield {
              ...group,
              ...(placed?.placement ? { placement: placed.placement } : {}),
              ...(placed?.flowPlacement ? { flowPlacement: placed.flowPlacement } : {}),
            };
          }
        })(),
        signal,
      ),
      scopeRoot = await scopes.finish();
    return {
      readingImplementation,
      groups,
      scopes: scopeRoot,
      ...(place ? { contentRoot: manifest.content.digest } : {}),
      ...(placeFlow ? { flowRoot: manifest.flow.digest } : {}),
    };
  } finally {
    await covered.dispose();
  }
}
