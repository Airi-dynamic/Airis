import { fileURLToPath } from "node:url";
import { currentObservation } from "../../../platform/task-progress.mjs";
import { semanticModuleClosure } from "../../semantic/evidence/semantic-module-closure.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { LogicalRangeWriter } from "../../logical/storage/logical-range-writer.mjs";
import {
  readStoredLogicalRange,
  storeLogicalRangeEntries,
} from "../../logical/storage/logical-range-store.mjs";
import { publishContentBatch } from "../content-publication-buffer.mjs";
import { mapBoundedIO } from "../../execution/resources/bounded-io.mjs";
import { LOGICAL_INLINE_BYTES, logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { logicalAddressFile } from "../../../src/shared/logical/logical-addresses.mjs";
import { compiledReadingUnits } from "./content-reading-unit.mjs";
import { readingPlacement } from "./content-reading-placement.mjs";
import { encodeLogicalAddressPayload } from "../../logical/composition/logical-address-codec.mjs";
import {
  readContentReadingSemanticProduct,
  contentReadingSemanticNodeKey,
} from "./content-reading-semantic-product.mjs";
import { logicalOutputEntries } from "../../logical/storage/logical-output-entries.mjs";

/** Complete native reading recipes before transport placement is published.
 * This owns the existing segment roots, never pack addresses or partial work. */
export async function prepareContentReadingSemantics({
  session,
  store,
  database,
  document,
  reading: groups,
  previous,
  previousSemantic,
  completed,
  physicalOutputs,
  signal,
  page,
}) {
  const closure = await semanticModuleClosure(
      ["srcs/compiler/content/reading/content-reading-semantics.mjs"],
      {
        root: fileURLToPath(new URL("../../../../", import.meta.url)),
        packageLocks: ["srcs/package-lock.json"],
      },
    ),
    implementation = keyOf(
      "native-reading-semantics/1",
      closure.identity,
      process.version,
      process.versions.v8,
      process.versions.zlib,
    ),
    inputs = { manifest: keyOf(document.manifest), groups: groups ?? null },
    input = keyOf(inputs),
    rowImplementation = implementation;
  let product, placement;
  const restore = async (body) => {
    const checked = currentObservation()?.meter("semanticOutputs", { unit: "复核语义文件" });
    product = await readContentReadingSemanticProduct(store, { body }, { page, input, implementation });
    for (const field of ["segments", "sharedEntries", "placementValues", "semanticOutputs"])
      await readStoredLogicalRange(store, product[field], signal);
    let batch = [];
    const present = async () => {
      const found = await mapBoundedIO(
        batch,
        Math.min(8, store.writeConcurrency ?? 8),
        (hash) => store.has(hash),
        { signal },
      );
      checked?.add(batch.length);
      batch = [];
      return found.every(Boolean);
    };
    for await (const [, hash] of logicalOutputEntries(store, product.semanticOutputs, signal)) {
      batch.push(hash);
      if (batch.length === 32 && !(await present())) return false;
    }
    return present();
  };
  const result = await session.node(
    "native-reading-semantics",
    1,
    { page, input },
    [implementation],
    async () => {
      let prior = previous?.rowImplementation === rowImplementation ? previous : null;
      if (!prior && previousSemantic) {
        try {
          const candidate = await readContentReadingSemanticProduct(store, previousSemantic);
          if (candidate.page === page && candidate.rowImplementation === rowImplementation) prior = candidate;
        } catch (error) {
          if (!["PAGE_PAYLOADS_UNAVAILABLE", "LOGICAL_RANGE_UNAVAILABLE"].includes(error.code)) throw error;
        }
      }
      placement = await readingPlacement({ store, database, previous: prior, signal });
      const semantic = await buildSemanticSegments({
        store,
        database,
        document,
        previous: prior,
        reusableRows: !!prior,
        rowImplementation,
        placement,
        physicalOutputs,
        signal,
      });
      product = {
        version: 1,
        kind: "native-reading-semantics",
        page,
        input,
        inputs,
        implementation,
        ...semantic,
      };
      return { body: await store.put(JSON.stringify(product)) };
    },
    {
      signal,
      verify: (value) => typeof value?.body === "string" && /^[a-f0-9]{64}$/u.test(value.body),
      restore: async (value) => {
        try {
          return await restore(value.body);
        } catch (error) {
          if (!["PAGE_PAYLOADS_UNAVAILABLE", "LOGICAL_RANGE_UNAVAILABLE"].includes(error.code)) throw error;
          return false;
        }
      },
    },
  );
  const reference = { key: result.key, result: result.digest };
  if (reference.key !== contentReadingSemanticNodeKey(product))
    throw Error("Completed reading semantic identity differs");
  await completed?.(reference);
  placement ??= await readingPlacement({ store, database, completed: product, signal });
  return { product, placement, reference };
}

async function buildSemanticSegments({
  store,
  database,
  document,
  previous,
  reusableRows,
  rowImplementation,
  placement,
  physicalOutputs,
  signal,
}) {
  const layout = document.layout;
  const processed = currentObservation()?.meter("layoutRows", { unit: "阅读行" });
  database.exec(
    "CREATE TEMP TABLE old_reading_segments(source TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID",
  );
  const putOld = database.prepare("INSERT INTO old_reading_segments VALUES(?,?)"),
    oldSegment = database.prepare("SELECT value FROM old_reading_segments WHERE source=?"),
    groupAt = database.prepare(
      "SELECT current.body,source.value FROM mount_groups current JOIN source_mount_groups source ON source.key=current.key WHERE current.key=?",
    ),
    scopeAt = database.prepare(
      "SELECT value FROM reading_scopes WHERE start<=? AND end>=? ORDER BY start DESC,end LIMIT 1",
    ),
    coverageAt = database.prepare(
      "SELECT ending FROM reading_scope_coverage WHERE start<=? ORDER BY start DESC LIMIT 1",
    );
  const scopeFor = (from, to) =>
    (coverageAt.get(from)?.ending ?? -1) < to ? undefined : scopeAt.get(from, to);
  if (reusableRows && previous.segments)
    for await (const { value } of logicalRangeRows(
      previous.segments,
      (ref) => readStoredLogicalRange(store, ref, signal),
      { signal },
    ))
      putOld.run(value.source, JSON.stringify(value));
  const semanticFiles = {},
    pending = new Map();
  let pendingBytes = 0;
  const emit = (target) => (bytes, hash) => {
      pending.set(hash, bytes);
      pendingBytes += bytes.length;
      if (target) target[logicalAddressFile(hash)] = hash;
      return logicalAddressFile(hash);
    },
    segments = new LogicalRangeWriter(emit()),
    flush = async () => {
      await publishContentBatch(store, pending, signal);
      pending.clear();
      pendingBytes = 0;
    },
    reading = compiledReadingUnits({
      store,
      manifest: document.manifest,
      signal,
      address: logicalAddressFile,
    });
  async function* leaves(reference, ordinal = 0, start = 0) {
    const page = await readStoredLogicalRange(store, reference, signal);
    if (page.children) {
      for (const child of page.children) {
        yield* leaves(child, ordinal, start);
        ordinal += child.count;
        start += child.extent;
      }
    } else {
      if (!page.rows) throw Error("Reading layout cannot contain a visibility mask");
      const rows = [];
      for (const { value, extent } of page.rows) {
        rows.push({ value, extent, ordinal, start });
        ordinal++;
        start += extent;
      }
      if (rows.length) yield { reference, rows };
    }
  }
  try {
    for await (const { reference, rows } of leaves(layout)) {
      placement.beginSegment();
      const groups = rows.map((row) => {
          const group = groupAt.get(row.value.key);
          if (group) return { ...JSON.parse(group.value), body: group.body };
          const scope = scopeFor(row.start, row.start + row.extent);
          return scope && JSON.parse(scope.value);
        }),
        nativeInput = keyOf(
          "reading-local-source/1",
          reference.digest,
          groups.map((group) => {
            if (!group) return null;
            // An ordinary scope supplies only its immutable native document
            // and root. Its contribution receipt belongs to private scope
            // reuse, not the recipes derived from that same native content.
            // Keep this projection explicit so future receipt fields cannot
            // invalidate every otherwise unchanged reading segment.
            if (!group.key) return { document: group.document, root: group.root };
            const { body: _body, placement: _placement, flowPlacement: _flowPlacement, ...native } = group;
            if (!group.document && group.textLayout) {
              const { from: _from, ...textLayout } = group.textLayout;
              native.textLayout = textLayout;
            }
            return native;
          }),
        ),
        old = placement.reusable && oldSegment.get(reference.digest),
        prior = old && JSON.parse(old.value);
      let segment;
      if (prior?.nativeInput === nativeInput) {
        const present = await mapBoundedIO(
          prior.files,
          Math.min(8, store.writeConcurrency ?? 8),
          (hash) => physicalOutputs?.[logicalAddressFile(hash)] === hash || store.has(hash),
          { signal },
        );
        if (present.every(Boolean)) {
          placement.retain(prior.shared);
          segment = prior;
        }
      }
      if (!segment) {
        const localFiles = {},
          shared = new Set(),
          members = new Map(),
          local = new LogicalRangeWriter(emit(localFiles), { inlineBytes: LOGICAL_INLINE_BYTES });
        for (const [index, row] of rows.entries()) {
          const unit = await placement.split(row, await reading.row(row), groups[index]),
            value = { kind: "payload-reading-unit", key: row.value.key, reading: unit };
          for (const entry of unit.shared) shared.add(entry.key);
          for (const [hash, address] of [...(unit.members ?? [])]) members.set(hash, address);
          if (Buffer.byteLength(JSON.stringify({ value, extent: 1 })) > local.pageBytes) {
            const bytes = encodeLogicalAddressPayload(JSON.stringify(value)),
              body = await store.put(bytes);
            localFiles[logicalAddressFile(body)] = body;
            local.append({ key: row.value.key, body, ordinary: unit.ordinary });
          } else local.append(value);
        }
        const root = local.finish();
        Object.assign(semanticFiles, localFiles);
        segment = {
          source: reference.digest,
          nativeInput,
          root,
          files: Object.values(localFiles),
          shared: [...shared],
          members: [...members],
          positions: placement.positions(),
        };
      }
      for (const hash of segment.files) semanticFiles[logicalAddressFile(hash)] = hash;
      segments.append({ ...segment, layout: reference, reused: segment === prior });
      processed?.add(rows.length);
      if (pendingBytes >= 1024 ** 2) await flush();
    }
    const segmentRoot = segments.finish();
    await flush();
    const shared = await placement.finish();
    return {
      rowImplementation,
      layoutRoot: layout.digest,
      source: layout,
      flowRoot: document.manifest.flow.digest,
      contentRoot: document.manifest.content.digest,
      segments: segmentRoot,
      ...shared,
      semanticOutputs: await storeLogicalRangeEntries(store, Object.entries(semanticFiles), signal),
    };
  } finally {
    reading.dispose();
  }
}
