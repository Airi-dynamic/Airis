import { gunzipSync } from "node:zlib";
import { task } from "../../../platform/task-progress.mjs";
import { fileURLToPath } from "node:url";
import { semanticModuleClosure } from "../../semantic/evidence/semantic-module-closure.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import {
  readStoredLogicalRange,
  storeLogicalRangeEntries,
} from "../../logical/storage/logical-range-store.mjs";
import { restorePayloadDirectoryOutputs } from "./content-payload-directory.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { logicalAddressFile } from "../../../src/shared/logical/logical-addresses.mjs";
import { payloadMountGroupValid } from "../../../src/shared/wire/payload-mount-group.mjs";
import { compiledReadingUnits } from "../reading/content-reading-unit.mjs";
import { bindReadingDependencies } from "../reading/content-reading-bindings.mjs";
import { stageReadingDeliveryReuse } from "../reading/content-reading-delivery-reuse.mjs";
import { readingDelivery } from "../reading/content-reading-delivery.mjs";
import { prepareContentReadingSemantics } from "../reading/content-reading-semantics.mjs";
import { readingDeliveryFrames } from "../reading/content-reading-delivery-frames.mjs";
import { payloadPackAddress } from "../../../src/shared/wire/payload-pack.mjs";

/** Transport placement consumes the completed document's layout header. Search
 * products and source envelopes do not define this ordered reading directory. */
export async function payloadMountLayout(store, products, signal) {
  if (!products?.source && !products?.composition) return undefined;
  const body = products.composition ?? products.source;
  signal?.throwIfAborted();
  const bytes = await store.get(body);
  if (!bytes) throw Object.assign(Error("Reading source unavailable"), { code: "PAGE_PAYLOADS_UNAVAILABLE" });
  const product = JSON.parse(bytes),
    document = products.composition ? product.document : product.content.document,
    manifestBytes = await store.get(document.manifest);
  if (!manifestBytes)
    throw Object.assign(Error("Reading layout unavailable"), { code: "PAGE_PAYLOADS_UNAVAILABLE" });
  const manifest = JSON.parse(manifestBytes);
  return manifest.version === 2 ? { layout: manifest.layout, manifest } : undefined;
}

/** Stable layout leaves retain their local reading products privately. Public
 * reading leaves group adjacent content and carry a complete native closure. */
export async function preparePayloadMountRows({
  store,
  session,
  page,
  reading: readingGroups,
  previousSemantic,
  previousReading,
  directRangeRoots = [],
  completedSemantic,
  database,
  layout: document,
  refs,
  previous,
  physicalOutputs,
  signal,
}) {
  const layout = document?.layout;
  if (!layout?.count) return null;
  const closure = await semanticModuleClosure(
      ["srcs/compiler/content/payload/content-payload-mount-rows.mjs"],
      {
        root: fileURLToPath(new URL("../../../../", import.meta.url)),
        packageLocks: ["srcs/package-lock.json"],
      },
    ),
    implementation = keyOf(
      "payload-mount-rows/4",
      closure.identity,
      process.version,
      process.versions.v8,
      process.versions.zlib,
    ),
    compatible =
      previous?.implementation === implementation && previous.reading === 4 && previous.light === true;
  if (
    compatible &&
    previous.layoutRoot === layout.digest &&
    previous.geometryRoot === document.manifest.geometry.digest &&
    previous.root.count === layout.count &&
    previous.root.extent === layout.extent &&
    previous.flowRoot === document.manifest.flow.digest &&
    previous.contentRoot === document.manifest.content.digest
  ) {
    const changed = database
        .prepare(
          "SELECT 1 FROM mount_groups current LEFT JOIN old_mount_groups old ON old.key=current.key " +
            "WHERE old.key IS NULL OR current.body<>json_extract(old.value,'$.body') LIMIT 1",
        )
        .get(),
      removed = database
        .prepare(
          "SELECT 1 FROM old_mount_groups old LEFT JOIN mount_groups current ON current.key=old.key " +
            "WHERE current.key IS NULL LIMIT 1",
        )
        .get();
    if (!changed && !removed) {
      const files = await restorePayloadDirectoryOutputs(store, previous.outputs, physicalOutputs, signal);
      if (files) {
        return {
          marker: {
            layoutRoot: layout.digest,
            root: previous.root,
            reading: 4,
            light: true,
          },
          receipt: previous,
          files,
        };
      }
    }
  }
  // Ordinary rows between closed scopes must not scan every earlier scope's
  // large descriptor merely to prove none contains the row. Prefix coverage
  // also handles nested/overlapping scopes; positive queries retain the exact
  // original innermost-start/end ordering.
  database.exec(
    "CREATE INDEX reading_scope_bounds ON reading_scopes(start DESC,end); " +
      "CREATE TEMP TABLE reading_scope_coverage(start INTEGER PRIMARY KEY,ending INTEGER NOT NULL); " +
      "INSERT INTO reading_scope_coverage " +
      "SELECT start,max(ending) OVER (ORDER BY start ROWS UNBOUNDED PRECEDING) " +
      "FROM (SELECT start,max(end) AS ending FROM reading_scopes GROUP BY start)",
  );
  const semantic = await prepareContentReadingSemantics({
      session,
      store,
      database,
      document,
      reading: readingGroups,
      previous,
      previousSemantic,
      completed: completedSemantic,
      physicalOutputs,
      signal,
      page,
    }),
    { product, placement } = semantic,
    frames = readingDeliveryFrames({ store, database, signal }),
    groupAt = database.prepare(
      "SELECT current.body,source.value FROM mount_groups current JOIN source_mount_groups source ON source.key=current.key WHERE current.key=?",
    ),
    scopeAt = database.prepare(
      "SELECT value FROM reading_scopes WHERE start<=? AND end>=? ORDER BY start DESC,end LIMIT 1",
    ),
    coverageAt = database.prepare(
      "SELECT ending FROM reading_scope_coverage WHERE start<=? ORDER BY start DESC LIMIT 1",
    ),
    scopeFor = (from, to) => ((coverageAt.get(from)?.ending ?? -1) < to ? undefined : scopeAt.get(from, to)),
    descriptor = async (row, group, unit) => {
      if (unit.ordinary || !group?.body)
        return { kind: "payload-reading-unit", key: row.value.key, reading: unit };
      const bytes = await store.get(group.body);
      if (!bytes)
        throw Object.assign(Error("Ordered mount descriptor unavailable"), {
          code: "PAGE_PAYLOADS_UNAVAILABLE",
        });
      const value = JSON.parse(gunzipSync(unwrapPayload(bytes)));
      if (!payloadMountGroupValid(value) || value.key !== row.value.key)
        throw Error("Ordered mount descriptor differs from its layout row");
      return { ...value, reading: unit };
    };
  let ordinal = 0,
    from = 0;
  for await (const { value: segment } of logicalRangeRows(
    product.segments,
    (ref) => readStoredLogicalRange(store, ref, signal),
    { signal },
  )) {
    const reference = segment.layout;
    if (!reference || reference.digest !== segment.source)
      throw Error("Completed reading segment has no source layout");
    frames.append({ ...segment, ordinal, from, layout: reference });
    ordinal += reference.count;
    from += reference.extent;
  }
  if (ordinal !== layout.count || from !== layout.extent)
    throw Error("Completed reading segments differ from the page layout");
  const replay = compiledReadingUnits({
    store,
    manifest: document.manifest,
    signal,
    address(hash) {
      const resource = refs.resource(hash);
      if (!resource) throw Error("Compiled reader resource is outside its page payloads");
      return resource.pack
        ? payloadPackAddress(logicalAddressFile(resource.pack), resource)
        : logicalAddressFile(hash);
    },
  });
  let delivered;
  const deliveryTask = task("交付原生阅读行", {
    object: page,
    action: "核对可复用的阅读行",
    unit: "阅读行",
    total: layout.count,
  });
  try {
    const staged = await stageReadingDeliveryReuse({
        store,
        database,
        previous,
        frames,
        // A transport/binding strategy change need not replay native recipes.
        // Existing reading4 leaves are revalidated against current native slices,
        // authority, positions and addresses; only a whole-root restore requires
        // the complete transport implementation identity checked above.
        reusable: previous?.reading === 4 && previous.rowImplementation === product.rowImplementation,
        signal,
      }),
      boundReading = await bindReadingDependencies({
        progress: deliveryTask,
        store,
        database,
        reading: replay,
        manifest: document.manifest,
        semantic: semantic.reference,
        previous,
        previousReading,
        page,
        signal,
      });
    const directMetadata =
      directRangeRoots.includes(layout.digest) &&
      directRangeRoots.includes(document.manifest.geometry.digest);
    const rangeAddresses = async (slices) => {
      // These complete native metadata trees already have authenticated direct
      // addresses. Their changing global paths are not recipe dependencies of
      // every reading leaf; older/non-direct delivery retains the hints below.
      if (directMetadata) return [];
      const members = new Map(),
        first = slices[0],
        last = slices.at(-1),
        from = frames.source(first.source).ordinal + first.from,
        to = frames.source(last.source).ordinal + last.to;
      // Reading rows already select these ordinals. Carry their immutable
      // geometry paths and the first visible successor's paths in the same
      // delivery leaf, instead of resolving each page through the physical
      // address index when native margin measurement reaches that boundary.
      const collect = async (root, from, to, following = false) => {
        let successor;
        const visit = async (reference, ordinal) => {
          if (
            ordinal + reference.count <= from ||
            (ordinal >= to && (!following || successor !== undefined || !reference.extent))
          )
            return;
          if (!reference.inline) {
            const resource = refs.resource(reference.digest);
            if (!resource) throw Error("Reading range is outside its page payloads");
            members.set(
              reference.digest,
              resource.pack
                ? payloadPackAddress(logicalAddressFile(resource.pack), resource)
                : logicalAddressFile(reference.digest),
            );
          }
          const page = await readStoredLogicalRange(store, reference, signal);
          if (page.source) await visit(page.source, ordinal);
          else if (page.children)
            for (const child of page.children) {
              await visit(child, ordinal);
              ordinal += child.count;
            }
          else if (following)
            for (const row of page.rows) {
              if (ordinal >= to && row.extent) {
                successor = ordinal;
                break;
              }
              ordinal++;
            }
        };
        await visit(root, 0);
        return successor;
      };
      const successor = await collect(document.manifest.geometry, from, to, true);
      await collect(layout, from, to);
      if (successor !== undefined) await collect(layout, successor, successor + 1);
      return [...members];
    };
    deliveryTask.current(page, "装配阅读行与正文位置");
    const delivery = await readingDelivery({
      store,
      placement,
      reading: boundReading,
      frames,
      refs,
      rangeAddresses,
      staged,
      signal,
    });
    for (let ordinal = 0; ordinal < layout.count;) {
      const frame = frames.at(ordinal),
        source = { source: frame.source, input: frame.nativeInput, slot: ordinal - frame.ordinal },
        retained = await delivery.retain(source);
      if (retained) {
        ordinal += retained;
        deliveryTask.update({ completed: ordinal });
        continue;
      }
      const row = await frames.row(frame, source.slot);
      // A changed ancestor control can invalidate a delivery group while the
      // local prose source remains identical. Rebuild only demanded rows.
      let value;
      if (frame.reused) {
        const group = groupAt.get(row.value.key),
          scope = !group && scopeFor(row.start, row.start + row.extent),
          current = group
            ? { ...JSON.parse(group.value), body: group.body }
            : scope && JSON.parse(scope.value),
          unit = await placement.split(row, await replay.row(row), current);
        value = await descriptor(row, current, unit);
      } else {
        const prepared = await frames.value(frame, source.slot),
          group = !prepared.reading.ordinary && groupAt.get(row.value.key);
        value = await descriptor(row, group, prepared.reading);
      }
      if (value.key !== row.value.key || value.reading.extent !== row.extent)
        throw Error("Ordered reading unit differs from its current layout");
      // The original layout row and compiled kind travel with the same native
      // reading recipe. Global flow positions come from this tree's prefix,
      // not from a second layout lookup or an absolute field in row identity.
      const { from: _from, to: _to, ordinal: _ordinal, ...localLayout } = row.value;
      await delivery.append({ ...value, layout: localLayout }, row.start, source);
      ordinal++;
      if (ordinal % 32 === 0 || ordinal === layout.count) deliveryTask.update({ completed: ordinal });
    }
    delivered = await delivery.finish();
    deliveryTask.end();
  } catch (error) {
    deliveryTask.end(error?.name === "AbortError" ? "cancelled" : "failed");
    throw error;
  } finally {
    replay.dispose();
  }
  const shared = await placement.finish(),
    { root, files, deliverySegments } = delivered;
  if (root.count !== layout.count || root.extent !== layout.extent)
    throw Error("Ordered reading delivery differs from its source flow");
  return {
    marker: { layoutRoot: layout.digest, root, reading: 4, light: true },
    receipt: {
      implementation,
      rowImplementation: product.rowImplementation,
      layoutRoot: layout.digest,
      geometryRoot: document.manifest.geometry.digest,
      source: layout,
      root,
      reading: 4,
      light: true,
      flowRoot: document.manifest.flow.digest,
      contentRoot: document.manifest.content.digest,
      sharedEntries: shared.sharedEntries,
      placementValues: shared.placementValues,
      segments: product.segments,
      semantic: semantic.reference,
      deliverySegments,
      semanticOutputs: product.semanticOutputs,
      outputs: await storeLogicalRangeEntries(store, Object.entries(files), signal),
    },
    files,
  };
}
