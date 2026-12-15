/** Completed production belongs to the current managed output request, even
 * before its final receipt exists. This is retention, not publication truth. */
import path from "node:path";
import { mkdir, readFile, readdir, realpath, rm } from "node:fs/promises";
import { canonical, digest, keyOf, atomicWrite } from "../storage/store.mjs";
import {
  pinTransactionCommandInputs,
  outputInputRegistrations,
} from "../command/inputs/command-output-input-pins.mjs";
import { storeLogicalRangeEntries, readStoredLogicalRange } from "../logical/storage/logical-range-store.mjs";
import { logicalRangeRows } from "../../src/shared/logical/logical-range.mjs";
import { outputManifestEntries } from "./output-manifest.mjs";
import { outputPath } from "./output-path.mjs";
import { readImmutableCommandSummary } from "../command/inputs/command-acquisition-record.mjs";
import { IndexTree } from "../index/index-tree.mjs";
import { readNativeLogicalProgram } from "../logical/program/logical-native-program-reader.mjs";
import { visitNativeLogicalProgram } from "../logical/program/logical-native-program-resources.mjs";
import { closedContributionNodeKey } from "../article/catalog/closed-contribution-directory.mjs";
import { readContentReadingSemanticProduct } from "../content/reading/content-reading-semantic-product.mjs";
import { readContentReadingGroupProduct } from "../content/reading/content-reading-group-product.mjs";

const hex = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const missing = (error) => {
  if (error.code === "ENOENT") return null;
  throw error;
};
const directoryFor = (root, output, identity) =>
  path.join(path.dirname(root), digest(output).slice(0, 16), "preparation", ...(identity ? [identity] : []));
const read = async (file) => readFile(file, "utf8").then(JSON.parse).catch(missing);
const captureKinds = new Map([
  ["minimap-native-logical-region", 1],
  ["minimap-native-anchor-raster", 2],
  ["minimap-area-tree-leaf", 1],
  ["minimap-area-tree-branch", 1],
]);
const captureWrites = new Map();
const captureTree = (store) => new IndexTree(store, { inlineBytes: 4096 });

async function updateCompletedDirectory(file, operation) {
  // Page workers report concurrently, but the parent owns this one mutable
  // root. A failed profile must neither lose another profile's result nor
  // poison its next successful update.
  const pending = (captureWrites.get(file) ?? Promise.resolve()).catch(() => {}).then(operation);
  captureWrites.set(file, pending);
  try {
    return await pending;
  } finally {
    if (captureWrites.get(file) === pending) captureWrites.delete(file);
  }
}

/** Follow the producer's typed references; a node locator alone owns no pixels.
 * The small visited map avoids reopening every descendant for each ancestor. */
async function captureResources(kind, value, { get, mark }, visited) {
  if (kind === "minimap-native-logical-region") {
    if (value.version !== 1 || !hex(value.native)) throw Error("invalid completed native region");
    await mark(value.native);
    return;
  }
  if (kind === "minimap-native-anchor-raster") {
    if (!hex(value.raster)) throw Error("invalid completed native raster");
    await mark(value.raster);
    return;
  }
  const area = async (reference, expected) => {
    if (!hex(reference?.body) || !hex(reference.sum)) throw Error("invalid completed native area reference");
    const known = visited.get(reference.body);
    if (known) {
      if (known.sum !== reference.sum || (expected && expected !== known.kind))
        throw Error("completed native area reference differs");
      return;
    }
    const body = JSON.parse(await get(reference.body)),
      kind = Array.isArray(body.children) ? "branch" : "leaf";
    if (body.version !== 1 || body.sum !== reference.sum || (expected && expected !== kind))
      throw Error("invalid completed native area body");
    await mark(body.sum);
    if (kind === "branch") for (const child of body.children) await area(child);
    else {
      if (!hex(body.source?.digest)) throw Error("invalid completed native area source");
      await mark(body.source.digest);
    }
    visited.set(reference.body, { sum: body.sum, kind });
  };
  await area(value, kind === "minimap-area-tree-leaf" ? "leaf" : "branch");
}

async function retainLogicalCapture(capture, { get, mark, nodes }) {
  if (!hex(capture.profile) || !hex(capture.key) || !hex(capture.result))
    throw Error("invalid completed logical capture locator");
  const value = JSON.parse(await get(capture.result));
  if (
    value.version !== 2 ||
    !hex(value.prepared) ||
    !Array.isArray(value.resources) ||
    !value.resources.every(hex)
  )
    throw Error("invalid completed logical capture result");
  const prepared = JSON.parse(await get(value.prepared));
  if (capture.profile !== keyOf(prepared.profile)) throw Error("completed native profile differs");
  for (const hash of value.resources) await mark(hash);
  nodes.set(capture.key, capture.result);
}

async function retainCaptureNodes(root, resources, areaResources = new Map()) {
  if (!root) return;
  const tree = captureTree({ get: resources.get });
  let after;
  do {
    const page = await tree.range(root, { after, limit: 256 });
    for (const [key, node] of page.entries) {
      if (!hex(key) || !captureKinds.has(node.kind) || !hex(node.result))
        throw Error("invalid completed native stage locator");
      const value = JSON.parse(await resources.get(node.result));
      await captureResources(node.kind, value, resources, areaResources);
      resources.nodes.set(key, node.result);
    }
    after = page.next;
  } while (after !== null);
}

/** A published map owns the same completed stage roots as its preparation.
 * Retaining this private reference survives replacement of that request slot;
 * no previous page body or failed-attempt history becomes part of the root. */
export async function retainCompletedNativeStages(reference, resources) {
  if (reference?.version !== 1 || !reference.captures) throw Error("invalid completed native stage product");
  const read = (ref) => readStoredLogicalRange({ get: resources.get }, ref);
  for await (const { value } of logicalRangeRows(reference.captures, read))
    await retainLogicalCapture(value, resources);
  await retainCaptureNodes(reference.nodes, resources);
}

export async function beginOutputPreparation({
  store,
  inputs,
  request,
  pages,
  sourcePages = [],
  sharedOutputs,
  ensureShared,
  signal,
}) {
  if (!inputs.manifest || !inputs.snapshot) return null;
  pages = [...new Set(pages)].sort();
  const root = await realpath(store.root),
    identity = keyOf("completed-output-preparation/1", inputs.snapshot, inputs.output, request, pages),
    head = { version: 1, identity, inputs, request, pages },
    reference = {
      version: 1,
      identity,
      snapshot: inputs.snapshot,
      root,
      head: await store.put(canonical(head)),
    },
    base = directoryFor(root, inputs.output),
    directory = directoryFor(root, inputs.output, identity);
  signal?.throwIfAborted();
  const preceding = await outputPreparation({ root: inputs.origin, output: inputs.output });
  // Output producers and renderer readers already hold their ordinary locks.
  // Only superseded slot metadata is removed; immutable CAS is left to GC.
  await mkdir(directory, { recursive: true });
  await transferCompletedSources({ store, preceding, head, directory, sourcePages, signal });
  await atomicWrite(path.join(directory, "current.json"), canonical(reference), { signal });
  await pinTransactionCommandInputs({
    root: inputs.origin,
    directory: path.dirname(path.dirname(inputs.manifest)),
    receipt: { ...inputs, generation: identity },
    preparation: reference,
  });
  for (const entry of await readdir(base, { withFileTypes: true }))
    if (entry.isDirectory() && hex(entry.name) && entry.name !== identity)
      await rm(path.join(base, entry.name), { recursive: true, force: true });
  return preparationWriter({ store, head, directory, sharedOutputs, ensureShared, signal });
}

async function transferCompletedSources({ store, preceding, head, directory, sourcePages, signal }) {
  const reference = preceding?.record.preparation;
  if (!reference || reference.identity === head.identity || reference.root !== (await realpath(store.root)))
    return;
  const previous = JSON.parse(await store.get(reference.head));
  if (
    previous.version !== 1 ||
    previous.identity !== reference.identity ||
    previous.inputs.output !== head.inputs.output ||
    previous.inputs.origin !== head.inputs.origin ||
    previous.inputs.snapshot !== reference.snapshot ||
    keyOf(
      "completed-output-preparation/1",
      previous.inputs.snapshot,
      previous.inputs.output,
      previous.request,
      previous.pages,
    ) !== previous.identity
  )
    throw Error("preceding source preparation ownership differs");
  const selected = new Map(),
    allowed = new Set(head.pages),
    tree = captureTree(store);
  for (const [page, source] of sourcePages) {
    if (!allowed.has(page) || typeof source !== "string" || !source)
      throw Error("selected source is outside the output preparation");
    let sources = selected.get(page);
    if (!sources) selected.set(page, (sources = new Set()));
    sources.add(source);
  }
  for (const [page, sources] of selected) {
    signal?.throwIfAborted();
    if (!previous.pages.includes(page)) continue;
    const file = path.join(digest(page), "source-nodes.json"),
      saved = await read(
        path.join(directoryFor(reference.root, head.inputs.output, reference.identity), file),
      );
    if (!saved) continue;
    if (saved.version !== 1 || saved.preparation !== reference.identity || saved.page !== page)
      throw Error("preceding completed source ownership differs");
    const rows = await tree.getMany(saved.root, [...sources].map(digest)),
      changes = [];
    for (const source of sources) {
      const node = rows.get(digest(source));
      if (!node?.key) continue;
      if (node.source !== source || !hex(node.key) || !hex(node.result))
        throw Error("invalid preceding completed source locator");
      // Transfer only the complete parent. Its typed product owns its exact
      // resources; unfinished frontiers and browser preparation stay behind.
      changes.push([digest(source), { source, key: node.key, result: node.result }]);
    }
    let reading = saved.reading;
    if (reading) {
      try {
        const { product } = await readContentReadingGroupProduct(store, reading);
        if (product.page !== page) throw Error("preceding reading groups belong to a different page");
      } catch (error) {
        if (error.code !== "PAGE_PAYLOADS_UNAVAILABLE") throw error;
        reading = null;
      }
    }
    let semanticReading = saved.semanticReading;
    if (semanticReading) {
      try {
        await readContentReadingSemanticProduct(store, semanticReading, { page });
      } catch (error) {
        if (error.code !== "PAGE_PAYLOADS_UNAVAILABLE") throw error;
        semanticReading = null;
      }
    }
    if (!changes.length && !reading && !semanticReading) continue;
    const root = changes.length ? (await tree.apply(null, changes)).root : null,
      target = path.join(directory, file);
    await mkdir(path.dirname(target), { recursive: true });
    await atomicWrite(
      target,
      canonical({
        version: 1,
        preparation: head.identity,
        page,
        root,
        ...(reading ? { reading } : {}),
        ...(semanticReading ? { semanticReading } : {}),
      }),
      { signal },
    );
  }
}

export async function openOutputPreparation({ store, inputs, pages, sharedOutputs, signal }) {
  const registration = await outputPreparation({ root: inputs.origin, output: inputs.output });
  if (!registration || registration.record.preparation.snapshot !== inputs.snapshot) return null;
  const reference = registration.record.preparation;
  if (reference.root !== (await realpath(store.root))) return null;
  const head = JSON.parse(await store.get(reference.head));
  if (head.inputs.manifest !== inputs.manifest) return null;
  if (pages?.some((page) => !head.pages.includes(page))) return null;
  return preparationWriter({
    store,
    head,
    directory: directoryFor(reference.root, inputs.output, reference.identity),
    sharedOutputs,
    signal,
  });
}

async function preparationWriter({ store, head, directory, sharedOutputs, ensureShared, signal }) {
  const identity = head.identity;
  const allowed = new Set(head.pages),
    directories = new WeakMap(),
    resourcesFor = (outputs) => {
      let pending = directories.get(outputs);
      if (!pending) {
        pending = storeLogicalRangeEntries(store, outputManifestEntries(outputs), signal);
        if (Object.isFrozen(outputs)) directories.set(outputs, pending);
      }
      return pending;
    },
    shared = await resourcesFor(sharedOutputs);
  const sourcePrior = async (page, source) => {
    if (!allowed.has(page)) throw Error("source prior is outside the output preparation");
    const saved = await read(path.join(directory, digest(page), "source-nodes.json"));
    if (!saved) return null;
    if (saved.version !== 1 || saved.preparation !== identity || saved.page !== page)
      throw Error("completed source prior ownership differs");
    const node = (await captureTree(store).getMany(saved.root, [digest(source)])).get(digest(source));
    if (!node?.key) return null;
    if (node.source !== source || !hex(node.key) || !hex(node.result))
      throw Error("invalid completed source prior locator");
    const bytes = await store.get(node.result);
    if (!bytes) return null;
    const value = JSON.parse(bytes);
    if (!hex(value.body)) throw Error("invalid completed source prior result");
    return { node, body: value.body };
  };
  let sharedReady;
  return {
    completedSource: completedSourceWriter({ store, head, directory }),
    async previousSemanticReading(page) {
      if (!allowed.has(page)) throw Error("reading semantics are outside the output preparation");
      const saved = await read(path.join(directory, digest(page), "source-nodes.json"));
      if (!saved) return null;
      if (saved.version !== 1 || saved.preparation !== identity || saved.page !== page)
        throw Error("completed reading semantic ownership differs");
      return saved.semanticReading ?? null;
    },
    async completedSemanticReading(page, node) {
      if (!allowed.has(page)) throw Error("reading semantics are outside the output preparation");
      const file = path.join(directory, digest(page), "source-nodes.json");
      await updateCompletedDirectory(file, async () => {
        const current = await read(path.join(directory, "current.json"));
        if (current?.identity !== identity) return;
        await readContentReadingSemanticProduct(store, node, { page });
        const saved = await read(file);
        if (saved && (saved.version !== 1 || saved.preparation !== identity || saved.page !== page))
          throw Error("completed reading semantic ownership differs");
        if (saved?.semanticReading?.key === node.key && saved.semanticReading.result === node.result) return;
        await mkdir(path.dirname(file), { recursive: true });
        await atomicWrite(
          file,
          canonical({
            ...saved,
            version: 1,
            preparation: identity,
            page,
            root: saved?.root ?? null,
            semanticReading: node,
          }),
          { signal },
        );
      });
    },
    async previousReading(page) {
      if (!allowed.has(page)) throw Error("reading groups are outside the output preparation");
      const saved = await read(path.join(directory, digest(page), "source-nodes.json"));
      if (!saved) return null;
      if (saved.version !== 1 || saved.preparation !== identity || saved.page !== page)
        throw Error("completed reading group ownership differs");
      return saved.reading ?? null;
    },
    async completedReading(page, node) {
      if (!allowed.has(page)) throw Error("reading groups are outside the output preparation");
      const file = path.join(directory, digest(page), "source-nodes.json");
      await updateCompletedDirectory(file, async () => {
        const current = await read(path.join(directory, "current.json"));
        if (current?.identity !== identity) return;
        const { product } = await readContentReadingGroupProduct(store, node);
        if (product.page !== page) throw Error("completed reading groups belong to a different page");
        const saved = await read(file);
        if (saved && (saved.version !== 1 || saved.preparation !== identity || saved.page !== page))
          throw Error("completed reading group ownership differs");
        if (saved?.reading?.key === node.key && saved.reading.result === node.result) return;
        await mkdir(path.dirname(file), { recursive: true });
        await atomicWrite(
          file,
          canonical({
            version: 1,
            preparation: identity,
            page,
            root: saved?.root ?? null,
            reading: node,
            ...(saved?.semanticReading ? { semanticReading: saved.semanticReading } : {}),
          }),
          { signal },
        );
      });
    },
    async previousSource(page, source) {
      const prior = await sourcePrior(page, source);
      // This is a candidate prior, not a current cache hit. The producer
      // separately binds its current identity to the complete output owner.
      return prior ? { body: prior.body } : null;
    },
    async ownsSource({ store: consumerStore, output, page, source, body, identity: sourceIdentity }) {
      if (
        consumerStore !== store ||
        output !== head.inputs.output ||
        !allowed.has(page) ||
        !hex(body) ||
        !hex(sourceIdentity)
      )
        return false;
      const prior = await sourcePrior(page, source);
      // Only a complete parent registered after its own producer succeeded
      // owns this reference. A partial export/native frontier cannot grant it.
      return Boolean(
        prior?.body === body &&
        prior.node.key ===
          keyOf("compiler-node/v1", "placed-logical-source", 2, { identity: sourceIdentity }, []),
      );
    },
    async body(page, pageHash, outputs, related = []) {
      signal?.throwIfAborted();
      await (sharedReady ??= Promise.resolve().then(ensureShared));
      if (!allowed.has(page) || !hex(pageHash))
        throw Error("completed body is outside the frozen output request");
      const resources = await Promise.all([outputs, ...related].map(resourcesFor)),
        body = { version: 1, preparation: identity, page, html: pageHash, resources, shared },
        hash = await store.put(canonical(body)),
        slot = path.join(directory, digest(page));
      await mkdir(slot, { recursive: true });
      await atomicWrite(
        path.join(slot, "body.json"),
        canonical({ version: 1, preparation: identity, page, body: hash }),
        { signal },
      );
      for (const entry of await readdir(slot, { withFileTypes: true }))
        if (entry.isDirectory() && hex(entry.name) && entry.name !== hash)
          await rm(path.join(slot, entry.name), { recursive: true, force: true });
      return captureOwner({ store, signal, identity, hash, slot });
    },
  };
}

/** A source is complete before its containing page can finish. Keep one
 * current locator per source in the same request/page slot as the body. */
function completedSourceWriter({ store, head, directory }) {
  const tree = captureTree(store);
  const update = async (page, source, operation) => {
    const file = path.join(directory, digest(page), "source-nodes.json");
    await updateCompletedDirectory(file, async () => {
      const current = await read(path.join(directory, "current.json"));
      if (current?.identity !== head.identity) return;
      const saved = await read(file);
      if (saved && (saved.version !== 1 || saved.preparation !== head.identity || saved.page !== page))
        throw Error("completed source directory ownership differs");
      const name = digest(source),
        previous = saved ? (await tree.getMany(saved.root, [name])).get(name) : null,
        value = await operation(previous);
      if (value === previous) return;
      const { root } = await tree.apply(saved?.root ?? null, [[name, value]]);
      if (saved?.root?.ref === root.ref) return;
      await mkdir(path.dirname(file), { recursive: true });
      await atomicWrite(
        file,
        canonical({
          version: 1,
          preparation: head.identity,
          page,
          root,
          ...(saved?.reading ? { reading: saved.reading } : {}),
          ...(saved?.semanticReading ? { semanticReading: saved.semanticReading } : {}),
        }),
      );
    });
  };
  return async (page, source, node) => {
    if (!head.pages.includes(page) || typeof source !== "string" || !source)
      throw Error("invalid completed source owner");
    if (node.kind === "closed-contribution-products") {
      if (
        !hex(node.identity) ||
        !hex(node.implementation) ||
        !hex(node.analysisKey) ||
        !Array.isArray(node.entries)
      )
        throw Error("invalid completed contribution ownership");
      const changes = [];
      for (const entry of node.entries) {
        await readCompletedContribution(store, entry, node);
        changes.push([digest(entry.occurrence), entry]);
      }
      return update(page, source, async (previous) => {
        const known = previous?.exports,
          same =
            known?.identity === node.identity &&
            known.implementation === node.implementation &&
            known.analysisKey === node.analysisKey;
        if (!changes.length && (!known || same)) return previous;
        const prior = same ? known.root : null,
          root = changes.length ? (await tree.apply(prior, changes)).root : null;
        return {
          ...previous,
          source,
          exports: {
            version: 1,
            identity: node.identity,
            implementation: node.implementation,
            analysisKey: node.analysisKey,
            root,
          },
        };
      });
    }
    if (node.kind === "native-logical-programs") {
      if (!hex(node.input) || !hex(node.implementation) || !Array.isArray(node.programs))
        throw Error("invalid completed native program ownership");
      const changes = [];
      for (const program of node.programs) {
        await readCompletedLogicalProgram(store, program, node.implementation);
        const { key, ...value } = program;
        changes.push([key, value]);
      }
      return update(page, source, async (previous) => {
        const known = previous?.programs,
          same = known?.input === node.input && known.implementation === node.implementation;
        if (!changes.length && (!known || same)) return previous;
        const prior = same ? known.root : null,
          root = changes.length ? (await tree.apply(prior, changes)).root : null;
        return {
          ...previous,
          source,
          programs: { version: 1, input: node.input, implementation: node.implementation, root },
        };
      });
    }
    if (!hex(node.key) || !hex(node.result)) throw Error("invalid completed source locator");
    const memo = JSON.parse(await store.get(node.result)),
      product = JSON.parse(await store.get(memo.body));
    const native = node.kind === "native-source-program";
    if (
      native
        ? product.version !== 1 ||
          product.kind !== "native-source-program" ||
          product.source !== source ||
          node.key !==
            keyOf("compiler-node/v1", "native-source-program", 1, { input: product.input, source }, [
              product.implementation,
            ])
        : ![1, 2].includes(product.version) ||
          product.kind !== "placed-logical-source" ||
          product.placement?.source !== source ||
          product.placement.page !== page ||
          node.key !==
            keyOf(
              "compiler-node/v1",
              "placed-logical-source",
              product.version,
              { identity: product.identity },
              [],
            )
    )
      throw Error("completed source belongs to a different placement");
    await update(page, source, (previous) => {
      const value = native
        ? { ...previous, source, native: { key: node.key, result: node.result } }
        : { ...previous, source, key: node.key, result: node.result };
      // The completed parent now owns these exact programs and locators.
      // Replace the partial frontier atomically, rather than retaining history.
      if (native) delete value.programs;
      else delete value.exports;
      return value;
    });
  };
}

async function readCompletedContribution(store, node, owner) {
  if (typeof node.occurrence !== "string" || !node.occurrence || !hex(node.key) || !hex(node.result))
    throw Error("invalid completed contribution locator");
  const reference = JSON.parse(await store.get(node.result));
  if (!hex(reference.body)) throw Error("invalid completed contribution result");
  const product = JSON.parse(await store.get(reference.body));
  if (
    product.version !== 1 ||
    product.kind !== "closed-contribution-product" ||
    product.occurrence !== node.occurrence ||
    product.implementation !== owner.implementation ||
    product.analysisKey !== owner.analysisKey ||
    node.key !== closedContributionNodeKey(product)
  )
    throw Error("completed contribution belongs to a different export");
  return { body: reference.body, product };
}

async function readCompletedLogicalProgram(store, node, implementation) {
  if (
    !hex(node.key) ||
    !hex(node.result) ||
    !hex(node.input) ||
    !hex(implementation) ||
    !node.context ||
    node.key !==
      keyOf("compiler-node/v1", "native-logical-program", 1, { input: node.input, context: node.context }, [
        implementation,
      ])
  )
    throw Error("invalid completed native program locator");
  const reference = JSON.parse(await store.get(node.result)),
    program = await readNativeLogicalProgram(store, reference);
  if (canonical(program.context) !== canonical(node.context))
    throw Error("completed native program context differs");
  return reference;
}

function captureOwner({ store, identity, hash, slot }) {
  const areaResources = new Map(),
    tree = captureTree(store),
    file = path.join(slot, hash, "capture-nodes.json");
  const retainNode = async (node, recover) => {
    const absent = Symbol("missing completed native resource"),
      resources = {
        async get(hash) {
          const bytes = await store.get(hash);
          if (!bytes) throw absent;
          return bytes;
        },
        async mark(hash) {
          if (!(await store.has(hash))) throw absent;
        },
      },
      visit = async (reader) => {
        const value = JSON.parse(await reader.get(node.result));
        await captureResources(node.kind, value, reader, areaResources);
      };
    try {
      await visit(resources);
    } catch (error) {
      if (error !== absent) throw error;
      // A restored node can read its old successful delivery through a pack.
      // Materialize only missing members before making this independent root.
      await recover(async (source) => {
        const adopt = async (hash) => {
          const bytes = await source.get(hash);
          if (!bytes || (await store.put(bytes)) !== hash) throw Error("missing completed native resource");
          return bytes;
        };
        await visit({
          get: async (hash) => (await store.get(hash)) ?? adopt(hash),
          mark: async (hash) => {
            if (!(await store.has(hash))) await adopt(hash);
          },
        });
      });
    }
    await updateCompletedDirectory(file, async () => {
      const current = await read(path.join(slot, "body.json"));
      if (current?.body !== hash) return;
      const saved = await read(file);
      if (saved && (saved.version !== 1 || saved.preparation !== identity || saved.body !== hash))
        throw Error("completed native directory ownership differs");
      const { root } = await tree.apply(saved?.root ?? null, [
        [node.key, { kind: node.kind, result: node.result }],
      ]);
      if (saved?.root.ref === root.ref) return;
      await mkdir(path.dirname(file), { recursive: true });
      await atomicWrite(file, canonical({ version: 1, preparation: identity, body: hash, root }));
    });
  };
  return {
    async completedStages() {
      const current = await read(path.join(slot, "body.json"));
      if (current?.body !== hash || current.preparation !== identity) return null;
      const directory = path.join(slot, hash),
        entries = (await readdir(directory).catch(missing)) ?? [],
        captures = [];
      for (const name of entries.sort()) {
        const profile = /^capture-([a-f0-9]{64})\.json$/u.exec(name);
        if (!profile) continue;
        const value = await read(path.join(directory, name));
        if (
          value?.version !== 1 ||
          value.preparation !== identity ||
          value.body !== hash ||
          value.kind !== "minimap-logical-capture" ||
          !hex(value.key) ||
          !hex(value.result)
        )
          throw Error("completed logical capture ownership differs");
        captures.push({ profile: profile[1], key: value.key, result: value.result });
      }
      const saved = await read(file);
      if (saved && (saved.version !== 1 || saved.preparation !== identity || saved.body !== hash))
        throw Error("completed native directory ownership differs");
      if (!captures.length && !saved) return null;
      return {
        version: 1,
        captures: await storeLogicalRangeEntries(store, captures),
        nodes: saved?.root ?? null,
      };
    },
    async completedCapture(node, recover = (operation) => operation(store)) {
      if (!hex(node.key) || !hex(node.result)) throw Error("invalid completed native stage locator");
      if (captureKinds.has(node.kind)) return retainNode(node, recover);
      if (node.kind !== "minimap-logical-capture") throw Error("unknown completed native stage");
      const value = JSON.parse(await store.get(node.result));
      if (value.version !== 2 || !hex(value.prepared)) throw Error("invalid completed logical capture");
      // Older successful deliveries may own an unchanged capture member only
      // inside a physical pack. Adopt those exact bytes through its existing
      // authenticated recovery reader before giving this stage its own root.
      if (node.reused) {
        const absent = [];
        for (const hash of value.resources) if (!(await store.has(hash))) absent.push(hash);
        if (absent.length)
          await recover(async (source) => {
            for (const hash of absent) {
              const bytes = await source.get(hash);
              if (!bytes || (await store.put(bytes)) !== hash)
                throw Error("missing completed capture resource");
            }
          });
      }
      const prepared = JSON.parse(await store.get(value.prepared)),
        current = await read(path.join(slot, "body.json"));
      if (current?.body !== hash) return;
      const checkpoint = {
        version: 1,
        preparation: identity,
        body: hash,
        kind: node.kind,
        key: node.key,
        result: node.result,
      };
      await mkdir(path.join(slot, hash), { recursive: true });
      await atomicWrite(
        path.join(slot, hash, "capture-" + keyOf(prepared.profile) + ".json"),
        canonical(checkpoint),
      );
    },
  };
}

export async function completedCaptureForBody({ root, output, store, page, pageHash, signal }) {
  const registration = await outputPreparation({ root, output });
  if (!registration) return null;
  const reference = registration.record.preparation;
  if (reference.root !== (await realpath(store.root))) return null;
  const slot = path.join(directoryFor(reference.root, output, reference.identity), digest(page)),
    current = await read(path.join(slot, "body.json"));
  if (!current || current.preparation !== reference.identity || current.page !== page) return null;
  const body = JSON.parse(await store.get(current.body));
  if (body.html !== pageHash) return null;
  return captureOwner({ store, signal, identity: reference.identity, hash: current.body, slot });
}

/** Kept separately from the visual producer graph: a completed original node
 * is observed only after its own compute/verify/restore has succeeded. */
export function completedCaptureSession(session, completed) {
  if (!completed) return session;
  const scoped = Object.create(session);
  scoped.node = async (...args) => {
    const kind =
      args[0] === "minimap-native-logical-input" && args[1] === 1
        ? "minimap-logical-capture"
        : captureKinds.get(args[0]) === args[1]
          ? args[0]
          : null;
    let reused = false;
    if (kind) {
      const options = args[5] ?? {};
      args[5] = {
        ...options,
        onCache(value) {
          reused ||= value.status === "reused";
          options.onCache?.(value);
        },
      };
    }
    const result = await session.node(...args);
    if (kind) await completed({ kind, key: result.key, result: result.digest, reused });
    return result;
  };
  return scoped;
}

export async function outputPreparation({ root, output }) {
  const storage = path.join(root, ".cache/command-inputs");
  if (!(await realpath(storage).catch(missing))) return null;
  return (
    (await outputInputRegistrations({ root, directory: storage })).find(
      (row) => row.output === output && row.record.preparation,
    ) ?? null
  );
}

/** Explicit output retirement releases its request as well. Cold archiving of
 * the display directory calls the same lifecycle with preparation preserved. */
export async function retireOutputPreparation({ root, output }) {
  const registration = await outputPreparation({ root, output });
  if (!registration) return;
  const { preparation, ...record } = registration.record;
  await atomicWrite(registration.file, canonical(record));
  await rm(directoryFor(preparation.root, output), { recursive: true, force: true });
}

export async function retainCompletedStages({
  registration,
  shared,
  get,
  mark,
  evidence,
  nodes,
  retainSource,
  retainNativeSource,
  retainContribution,
  retainReading,
  retainSemanticReading,
}) {
  const reference = registration.record.preparation;
  if (!reference || reference.root !== shared) return;
  const head = JSON.parse(await get(reference.head)),
    input = registration.pins.find((pin) => pin.snapshot === reference.snapshot);
  if (
    head.version !== 1 ||
    head.identity !== reference.identity ||
    head.inputs?.output !== registration.output ||
    head.inputs.snapshot !== reference.snapshot ||
    !input ||
    head.inputs.origin !== registration.record.origin ||
    keyOf(
      "completed-output-preparation/1",
      head.inputs.snapshot,
      head.inputs.output,
      head.request,
      head.pages,
    ) !== head.identity ||
    !Array.isArray(head.pages)
  )
    throw Error("output preparation input ownership differs");
  // Reacquiring identical inputs can move the immutable tree. Its snapshot
  // identity survives; the current input pin owns the tree used for evidence.
  const summary = readImmutableCommandSummary(input.manifest, {
    root: head.inputs.origin,
    storage: path.dirname(path.dirname(input.manifest)),
  });
  if (summary.identity !== head.inputs.snapshot) throw Error("output preparation snapshot differs");
  const directory = directoryFor(shared, registration.output, reference.identity),
    allowed = new Set(head.pages),
    store = { get },
    tree = captureTree(store),
    areaResources = new Map(),
    resources = async (root) => {
      for await (const { value } of logicalRangeRows(root, (ref) => readStoredLogicalRange(store, ref))) {
        if (!Array.isArray(value) || value.length !== 2 || !hex(value[1]))
          throw Error("invalid completed body resource");
        outputPath("/compiler-output", value[0]);
        await mark(value[1]);
      }
    },
    record = async (file) => {
      const bytes = await readFile(file);
      if ((await realpath(file)) !== file) throw Error("redirected completed stage");
      evidence.push({ file, digest: digest(bytes) });
      return JSON.parse(bytes);
    };
  const current = await record(path.join(directory, "current.json"));
  if (canonical(current) !== canonical(reference)) throw Error("output preparation changed");
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !hex(entry.name)) continue;
    const slot = path.join(directory, entry.name);
    await retainCompletedSources({
      slot,
      head,
      record,
      tree,
      get,
      nodes,
      retainSource,
      retainNativeSource,
      retainContribution,
      retainReading,
      retainSemanticReading,
    });
    const bodyRecord = await record(path.join(slot, "body.json")).catch(missing);
    if (!bodyRecord) continue;
    if (
      bodyRecord.preparation !== head.identity ||
      !allowed.has(bodyRecord.page) ||
      digest(bodyRecord.page) !== entry.name
    )
      throw Error("completed body ownership differs");
    const body = JSON.parse(await get(bodyRecord.body));
    if (body.version !== 1 || body.preparation !== head.identity || body.page !== bodyRecord.page)
      throw Error("invalid completed body");
    await mark(body.html);
    for (const root of body.resources) await resources(root);
    await resources(body.shared);
    const captures = path.join(slot, bodyRecord.body);
    for (const name of (await readdir(captures).catch(missing)) ?? []) {
      if (!/^capture-[a-f0-9]{64}\.json$/u.test(name)) continue;
      const checkpoint = await record(path.join(captures, name));
      if (
        checkpoint.version !== 1 ||
        checkpoint.kind !== "minimap-logical-capture" ||
        checkpoint.body !== bodyRecord.body ||
        checkpoint.preparation !== head.identity ||
        !hex(checkpoint.key) ||
        !hex(checkpoint.result)
      )
        throw Error("invalid completed logical capture ownership");
      await retainLogicalCapture(
        {
          profile: name.slice("capture-".length, -".json".length),
          key: checkpoint.key,
          result: checkpoint.result,
        },
        { get, mark, nodes },
      );
    }
    const completed = await record(path.join(captures, "capture-nodes.json")).catch(missing);
    if (completed) {
      if (
        completed.version !== 1 ||
        completed.body !== bodyRecord.body ||
        completed.preparation !== head.identity ||
        !completed.root
      )
        throw Error("invalid completed native directory ownership");
      await retainCaptureNodes(completed.root, { get, mark, nodes }, areaResources);
    }
  }
}

async function retainCompletedSources({
  slot,
  head,
  record,
  tree,
  get,
  nodes,
  retainSource,
  retainNativeSource,
  retainContribution,
  retainReading,
  retainSemanticReading,
}) {
  const completed = await record(path.join(slot, "source-nodes.json")).catch(missing);
  if (!completed) return;
  if (
    completed.version !== 1 ||
    completed.preparation !== head.identity ||
    !head.pages.includes(completed.page) ||
    digest(completed.page) !== path.basename(slot) ||
    (!completed.root && !completed.reading && !completed.semanticReading)
  )
    throw Error("invalid completed source ownership");
  if (completed.semanticReading) {
    await retainSemanticReading(completed.semanticReading, { page: completed.page });
    nodes.set(completed.semanticReading.key, completed.semanticReading.result);
  }
  if (completed.reading) {
    await retainReading(completed.reading, { page: completed.page });
    nodes.set(completed.reading.key, completed.reading.result);
  }
  if (!completed.root) return;
  let after;
  do {
    const page = await tree.range(completed.root, { after, limit: 256 });
    for (const [key, node] of page.entries) {
      if (
        typeof node.source !== "string" ||
        key !== digest(node.source) ||
        (node.key !== undefined && (!hex(node.key) || !hex(node.result))) ||
        (node.native !== undefined && (!hex(node.native.key) || !hex(node.native.result))) ||
        (!node.key && !node.native && !node.programs && !node.exports)
      )
        throw Error("invalid completed source stage locator");
      if (node.exports) {
        const exports = node.exports;
        if (
          exports.version !== 1 ||
          !hex(exports.identity) ||
          !hex(exports.implementation) ||
          !hex(exports.analysisKey) ||
          exports.root === undefined
        )
          throw Error("invalid partial source export ownership");
        let cursor;
        while (exports.root && cursor !== null) {
          const batch = await tree.range(exports.root, { after: cursor, limit: 256 });
          for (const [key, value] of batch.entries) {
            if (key !== digest(value.occurrence)) throw Error("completed contribution occurrence differs");
            const { body, product } = await readCompletedContribution({ get }, value, exports);
            await retainContribution(product, {
              occurrence: value.occurrence,
              input: product.input,
              body,
              locator: { key: value.key, result: value.result },
            });
          }
          cursor = batch.next;
        }
      }
      if (node.programs) {
        const programs = node.programs;
        if (
          programs.version !== 1 ||
          !hex(programs.input) ||
          !hex(programs.implementation) ||
          programs.root === undefined
        )
          throw Error("invalid partial native source ownership");
        let cursor;
        while (programs.root && cursor !== null) {
          const batch = await tree.range(programs.root, { after: cursor, limit: 256 });
          for (const [key, value] of batch.entries) {
            const reference = await readCompletedLogicalProgram(
              { get },
              { ...value, key },
              programs.implementation,
            );
            await visitNativeLogicalProgram({ get }, reference);
            nodes.set(key, value.result);
          }
          cursor = batch.next;
        }
      }
      if (node.key) {
        const value = JSON.parse(await get(node.result));
        if (!hex(value.body)) throw Error("invalid completed source result");
        await retainSource(value.body, { source: node.source, page: completed.page, node: node.key });
        nodes.set(node.key, node.result);
      }
      if (node.native) {
        const value = JSON.parse(await get(node.native.result));
        if (!hex(value.body)) throw Error("invalid completed native source result");
        await retainNativeSource(value, { source: node.source, node: node.native.key });
        nodes.set(node.native.key, node.native.result);
      }
    }
    after = page.next;
  } while (after !== null);
}
