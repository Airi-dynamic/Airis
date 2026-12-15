import { gzipSync, gunzipSync } from "node:zlib";
import { wrapPayload, unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { LogicalOutputCatalog } from "../../logical/storage/logical-output-catalog.mjs";
import {
  readStoredLogicalRange,
  storeLogicalRangeEntries,
  storeLogicalRangeRoots,
} from "../../logical/storage/logical-range-store.mjs";
import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { digest, canonical } from "../../storage/content-identity.mjs";
import {
  SEARCH_PROJECTION_VERSION,
  searchSectionIdentity,
} from "../../../src/shared/search/search-projection.mjs";
import {
  SEARCH_SEED_TREE_ENCODING,
  SEARCH_SEED_TREE_ROWS,
  SEARCH_SEED_TREE_BYTES,
  SEARCH_SEED_TREE_FANOUT,
  seedTreeFile,
  checkSeedTree,
  checkSeedTreeMetadata,
  checkSeedTreeNode,
  readSearchSeedPagesAsync,
} from "../../../src/shared/search/search-seed-tree.mjs";
import {
  isSeedCompositionEncoding,
  checkSeedComposition,
  checkSeedCompositionSource,
} from "../../../src/shared/search/search-seed-composition.mjs";
import { logicalNativeDocumentReader } from "../../logical/program/logical-native-document-reader.mjs";
import { logicalNodeAddress } from "../../../src/shared/logical/logical-document.mjs";

const publicSeedPolicy = "coarse-placed-sections/1";

/** Source completion remains contribution-local. Public search delivery joins
 * those accepted rows into the mature bounded tree, independently of source
 * boundaries. No parser, owner allocation or sparse posting directory runs. */
export async function storeComposedSearchSeed({
  store,
  progress,
  sources,
  signal,
  previous,
  previousSources,
  previousPolicy,
  manifest,
  outline,
  sectionRows,
  local = false,
}) {
  const progressRows = progress?.meter("seedRows", { unit: "条检索记录" });
  const outputs = await LogicalOutputCatalog.open(store, signal),
    native = logicalNativeDocumentReader({ store, manifest, signal }),
    // Public rows belong to this page placement. Private source products keep
    // their stable keys; reading a search result need not rebuild page offsets.
    policy =
      publicSeedPolicy +
      ":" +
      digest(
        canonical([manifest.index, manifest.flow, manifest.flowPositions ?? null, outline?.root ?? null]),
      ),
    sections = [],
    sectionSlots = new Map(),
    levels = [];
  let parts = [],
    partBytes = 0,
    count = 0,
    localFoldProofs;
  const read = async (hash, lifetime = signal) => {
      lifetime?.throwIfAborted();
      const bytes = await store.get(hash);
      lifetime?.throwIfAborted();
      if (!bytes) throw Error("Completed source search payload is unavailable");
      return JSON.parse(gunzipSync(unwrapPayload(bytes)));
    },
    publish = async (value) => {
      signal?.throwIfAborted();
      const body = await store.put(
        wrapPayload(
          gzipSync(Buffer.from(typeof value === "string" ? value : JSON.stringify(value)), { level: 6 }),
        ),
      );
      outputs.includeOutput(seedTreeFile(body), body);
      return body;
    },
    branch = async (children) => {
      if (children.length === 1) return children[0];
      const refs = children.map((child) => child.ref),
        count = refs.reduce((sum, ref) => sum + ref.count, 0),
        from = children[0].from,
        body = await publish({ version: 1, kind: "page-search-seed-branch", from, count, children: refs });
      return {
        from,
        ref: {
          body,
          count,
          bytes: refs.reduce((sum, ref) => sum + ref.bytes, 0),
          height: 1 + Math.max(...refs.map((ref) => ref.height)),
        },
      };
    },
    append = async (entry, level = 0) => {
      const current = (levels[level] ??= []);
      current.push(entry);
      if (current.length === SEARCH_SEED_TREE_FANOUT) {
        levels[level] = [];
        await append(await branch(current), level + 1);
      }
    },
    flush = async () => {
      if (!parts.length) return;
      const from = count - parts.length,
        body = await publish(
          '{"version":1,"kind":"page-search-seed-rows","from":' +
            from +
            ',"count":' +
            parts.length +
            ',"rows":[' +
            parts.join(",") +
            "]}",
        );
      await append({ from, ref: { body, count: parts.length, bytes: partBytes, height: 0 } });
      parts = [];
      partBytes = 0;
    };
  const positions = manifest.flowPositions,
    positionIndex = (index) => native.index(index),
    anchors = positions && positionIndex(positions.anchors),
    pages = positions && positionIndex(positions.pages),
    locate = async (tree, index, keys) => {
      const requested = [...new Set(keys)],
        found = await tree.getMany(index.root, requested.map(digest));
      return new Map(requested.map((key) => [key, found.get(digest(key))]));
    },
    placeFlows = async (bindings) => {
      if (!positions) return new Map(bindings);
      const active = bindings.filter(([, flow]) => flow),
        found = await locate(
          anchors,
          positions.anchors,
          active.map(([, flow]) => logicalNodeAddress("node", flow.key)),
        ),
        states = active.map(([id, flow]) => {
          const [address, slot] = found.get(logicalNodeAddress("node", flow.key));
          return { id, flow, address, from: slot };
        });
      let frontier = await locate(
        pages,
        positions.pages,
        states.map(({ address }) => address),
      );
      const result = new Map(bindings);
      let pending = states;
      while (pending.length) {
        signal?.throwIfAborted();
        const next = [];
        for (const state of pending) {
          const page = frontier.get(state.address);
          // Flow positions are logical row ordinals, independently of any
          // range extent. The anchor already owns the leaf-local row slot.
          state.from += page.beforeCount;
          if (page.parent === null) {
            if (page.reference.digest !== positions.root.digest)
              throw Error("Logical range ancestry differs");
            result.set(state.id, { ...state.flow, from: state.from });
          } else {
            state.address = page.parent;
            next.push(state);
          }
        }
        pending = next;
        if (pending.length)
          frontier = await locate(
            pages,
            positions.pages,
            pending.map(({ address }) => address),
          );
      }
      return result;
    };
  const bindSections = async () => {
    const navigation = new Map(),
      titles = new Map(
        sections
          .filter((section) => typeof section.title === "string")
          .map((section) => [section.slug, section.title]),
      ),
      known = new Set(sections.map((section) => section.slug)),
      readSections = async function* () {
        if (sectionRows) yield* sectionRows;
        else
          for await (const { value } of logicalRangeRows(
            outline.root,
            (ref) => readStoredLogicalRange(store, ref, signal),
            { signal },
          ))
            yield value;
      };
    for await (const section of readSections()) {
      signal?.throwIfAborted();
      const { id, parent, depth, part, title } = section;
      navigation.set(id, { id, parent: parent ?? null, depth, part, title });
    }
    const titleOf = async (section) => {
      if (titles.has(section.id)) return titles.get(section.id);
      let title = section.title;
      if (typeof title !== "string") {
        const parts = [];
        for await (const { value } of logicalRangeRows(
          title,
          (ref) => readStoredLogicalRange(store, ref, signal),
          { signal },
        ))
          parts.push(value);
        title = parts.join("");
      }
      titles.set(section.id, title);
      return title;
    };
    for (const section of sections.slice()) {
      signal?.throwIfAborted();
      // Nested source metadata cannot certify the enclosing page's ancestry.
      delete section.sectionPath;
      const path = [];
      let id = section.slug,
        complete = true;
      while (id) {
        const current = navigation.get(id);
        if (!current) {
          complete = false;
          break;
        }
        path.push({
          id,
          parent: current.parent,
          depth: current.depth,
          ...(current.part === undefined ? {} : { part: current.part }),
          title: await titleOf(current),
        });
        id = current.parent;
      }
      if (!complete || !path.length) continue;
      section.sectionPath = path.reverse();
      for (const [index, ancestor] of path.entries())
        if (!known.has(ancestor.id)) {
          known.add(ancestor.id);
          // Search row section slots stay fixed. An ancestor with no own
          // searchable row joins the same metadata table after those slots.
          sections.push({
            slug: ancestor.id,
            d: ancestor.depth,
            title: ancestor.title,
            sectionPath: path.slice(0, index + 1),
          });
        }
    }
  };
  const rows = async function* (source) {
    checkSeedCompositionSource(source);
    const value = await read(source.seed.body);
    if (isSeedCompositionEncoding(source.seed.encoding)) {
      const header = checkSeedComposition(value, source.seed.encoding);
      if (header.count !== source.count) throw Error("Source search composition count differs");
      for await (const { value: child, extent } of logicalRangeRows(
        header.sources,
        (ref) => readStoredLogicalRange(store, ref, signal),
        { signal },
      )) {
        checkSeedCompositionSource(child, header.version);
        if (extent !== child.count) throw Error("Source search contribution count differs");
        yield* rows(child);
      }
      return;
    }
    const header = checkSeedTree(value);
    if (header.count !== source.count) throw Error("Source search tree count differs");
    const metadata = await read(header.metadata),
      seed = checkSeedTreeMetadata(metadata, header);
    if (local) localFoldProofs = seed.foldProofs;
    const localSections = seed.sections.map((section) => {
      const key = searchSectionIdentity(section);
      if (!sectionSlots.has(key)) {
        sectionSlots.set(key, sections.length);
        sections.push(section);
      }
      return sectionSlots.get(key);
    });
    for await (const page of readSearchSeedPagesAsync(
      header,
      (body, lifetime) => (body === header.metadata ? metadata : read(body, lifetime)),
      { signal },
    )) {
      const localFlow = (row) =>
          source.flow && row.flow?.from !== undefined
            ? { ...row.flow, from: source.flow.from + row.flow.from }
            : null,
        owners = [
          ...new Set(
            page.rows
              .filter((row) => !localFlow(row))
              .map((row) => row.o)
              .filter(Boolean),
          ),
        ],
        references = await native.resolve(owners.map((id) => logicalNodeAddress("id", id)));
      await native.descriptors(references.values());
      const bindings = owners.map((id) => {
          const node = references.get(logicalNodeAddress("id", id))?.node;
          return [id, node?.span ? { key: node.key, count: node.span.count } : null];
        }),
        flows = await placeFlows(bindings);
      for (const input of page.rows) {
        // Author defaults belong to the search projection. The live reader
        // resolves only owners affected by actual disclosure changes; private
        // source proofs remain with their completed contribution products.
        const { foldProof: proofReference, folds: proof, flow: _oldFlow, ...row } = input,
          flow = localFlow(input) ?? flows.get(row.o);
        yield {
          ...row,
          s: localSections[row.s],
          ...(flow ? { flow } : {}),
          ...(local && proofReference !== undefined ? { foldProof: proofReference } : {}),
          ...(local && proof ? { folds: proof } : {}),
        };
      }
    }
  };
  const reusePrevious = async (current) => {
    if (previousPolicy !== policy || previous?.encoding !== SEARCH_SEED_TREE_ENCODING || !previousSources)
      return false;
    const old = [];
    for await (const { value } of logicalRangeRows(
      previousSources,
      (ref) => readStoredLogicalRange(store, ref, signal),
      { signal },
    ))
      old.push(value);
    if (old.length !== current.length) return false;
    const header = checkSeedTree(await read(previous.body)),
      metadata = checkSeedTreeMetadata(await read(header.metadata), header),
      changes = [];
    let cursor = 0;
    for (let index = 0; index < current.length; index++) {
      const next = current[index],
        before = old[index];
      if (next.count !== before.count) return false;
      if (next.count === 0) continue;
      checkSeedCompositionSource(next);
      checkSeedCompositionSource(before);
      // Leaf payloads contain absolute row starts. A row-count change or a
      // different local section table needs the ordinary complete encoding;
      // neither can be certified by unchanged text or source filenames.
      if (canonical(next.seed) !== canonical(before.seed)) {
        if (
          next.seed.encoding !== SEARCH_SEED_TREE_ENCODING ||
          before.seed.encoding !== SEARCH_SEED_TREE_ENCODING
        )
          return false;
        const nextHeader = checkSeedTree(await read(next.seed.body)),
          oldHeader = checkSeedTree(await read(before.seed.body));
        if (
          nextHeader.count !== next.count ||
          oldHeader.count !== before.count ||
          nextHeader.sections !== oldHeader.sections
        )
          return false;
        changes.push({ from: cursor, to: cursor + next.count, source: next });
      }
      cursor += next.count;
    }
    if (cursor !== header.count) return false;
    // Equal local section tables at every changed contribution preserve their
    // first-appearance order and therefore this exact global slot mapping.
    sections.push(...metadata.sections);
    sections.forEach((section, index) => sectionSlots.set(searchSectionIdentity(section), index));
    const leaves = async function* (ref, from) {
      if (!ref.height) {
        yield { ref, from };
        return;
      }
      const node = checkSeedTreeNode(await read(ref.body), ref, from);
      let cursor = from;
      for (const child of node.children) {
        yield* leaves(child, cursor);
        cursor += child.count;
      }
    };
    let changed = 0,
      iterator;
    const advance = async (ordinal) => {
      while (changes[changed]?.to <= ordinal) {
        const done = await iterator?.next();
        if (done && !done.done) throw Error("Changed search contribution exceeds its row count");
        await iterator?.return?.();
        iterator = undefined;
        changed++;
      }
    };
    try {
      for await (const leaf of leaves(header.root, 0)) {
        signal?.throwIfAborted();
        const end = leaf.from + leaf.ref.count;
        await advance(leaf.from);
        if (!changes[changed] || changes[changed].from >= end) {
          outputs.includeOutput(seedTreeFile(leaf.ref.body), leaf.ref.body);
          await append(leaf);
          count += leaf.ref.count;
          progressRows?.set(count);
          continue;
        }
        const node = checkSeedTreeNode(await read(leaf.ref.body), leaf.ref, leaf.from);
        for (let slot = 0; slot < node.rows.length; slot++) {
          const ordinal = leaf.from + slot;
          await advance(ordinal);
          const change = changes[changed];
          let row = node.rows[slot];
          if (change && change.from <= ordinal && ordinal < change.to) {
            iterator ??= rows(change.source)[Symbol.asyncIterator]();
            const next = await iterator.next();
            if (next.done) throw Error("Changed search contribution lost its rows");
            row = next.value;
          }
          await addRow(row);
        }
        // Keep accepted coarse boundaries. A changed leaf may split at the
        // unchanged byte/row budgets, without shifting unrelated later leaves.
        await flush();
      }
      if (iterator) {
        const done = await iterator.next();
        if (!done.done) throw Error("Changed search contribution exceeds its row count");
      }
    } finally {
      await iterator?.return?.();
    }
    return true;
  };
  const addRow = async (row) => {
    signal?.throwIfAborted();
    const text = JSON.stringify(row).replaceAll("<", "\\u003c"),
      bytes = Buffer.byteLength(text);
    if (parts.length && (parts.length >= SEARCH_SEED_TREE_ROWS || partBytes + bytes > SEARCH_SEED_TREE_BYTES))
      await flush();
    parts.push(text);
    partBytes += bytes;
    count++;
    if (progressRows && count % 256 === 0) progressRows.set(count);
  };
  try {
    const current = [];
    for await (const source of sources) current.push(source);
    progressRows?.set(0, { total: current.reduce((n, source) => n + source.count, 0), closed: true });
    const reused = await reusePrevious(current);
    for (const source of reused ? [] : current) {
      signal?.throwIfAborted();
      if (!source.count) continue;
      progress?.current(source.source, "装配跨文档检索");
      for await (const row of rows(source)) await addRow(row);
    }
    await flush();
    progressRows?.set(count);
    let root;
    for (const pending of levels) {
      const children = root ? [...pending, root] : pending;
      if (children.length) root = await branch(children);
    }
    let seed;
    if (root) {
      if (!local) await bindSections();
      const metadata = {
          v: 2,
          projection: SEARCH_PROJECTION_VERSION,
          sections,
          ...(localFoldProofs ? { foldProofs: localFoldProofs } : {}),
        },
        prefix = JSON.stringify(metadata).replaceAll("<", "\\u003c").slice(0, -1) + ',"b":[',
        bytes = Buffer.byteLength(prefix) + root.ref.bytes + count - 1 + 2,
        header = checkSeedTree({
          version: 1,
          kind: "page-search-seed-tree",
          metadata: await publish({ version: 1, kind: "page-search-seed-metadata", seed: metadata }),
          projection: SEARCH_PROJECTION_VERSION,
          count,
          bytes,
          root: root.ref,
          sections: digest(canonical(sections)),
        }),
        body = await publish(header);
      seed = { body, file: seedTreeFile(body), bytes, encoding: SEARCH_SEED_TREE_ENCODING };
    } else seed = { inline: { v: 2, projection: SEARCH_PROJECTION_VERSION, sections: [], b: [] } };
    return { seed, outputs: await outputs.finish(), policy };
  } finally {
    native.dispose();
    await outputs.dispose();
  }
}

/** Public ownership omits delivery trees of the source contributions. Their
 * unchanged document/closed-product roots still retain them as private CAS
 * inputs. Preserve every untouched output subtree for the physical delta. */
export async function withoutSourceSearchOutputs(store, roots, signal) {
  const prune = async (ref) => {
    const page = await readStoredLogicalRange(store, ref, signal);
    if (page.source) return prune(page.source);
    if (page.children) {
      const children = [];
      let changed = false;
      for (const child of page.children) {
        const next = await prune(child);
        changed ||= next !== child;
        if (next) children.push(next);
      }
      return changed ? (children.length ? storeLogicalRangeRoots(store, children, signal) : null) : ref;
    }
    const keep = page.rows.filter(({ value }) => !value[0].startsWith("search-seeds/"));
    if (keep.length === page.rows.length) return ref;
    return keep.length
      ? storeLogicalRangeEntries(
          store,
          keep.map(({ value }) => value),
          signal,
        )
      : null;
  };
  return storeLogicalRangeRoots(
    store,
    (async function* () {
      for await (const root of roots) if (root) yield await prune(root);
    })(),
    signal,
  );
}
