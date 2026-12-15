/** Owned, paged normalized inputs. A descriptor is not a caller-supplied hash:
 * it requires the completed writer's proof in the controlled store. No native
 * answer, source binding, or publication acceptance is inferred by this layer. */
import path from "node:path";
import { mkdir, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { canonical, keyOf, digest } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/storage-access.mjs";
import { PackedProofStore } from "../../storage/proofs/proof-storage-access.mjs";
import { ProofMemo, ProofIntegrityError } from "../../storage/proofs/proof-memo.mjs";
import { semanticModuleClosure } from "../../semantic/evidence/semantic-module-closure.mjs";
import { acquireReader } from "../../storage/proofs/proof-storage-access.mjs";

const kind = "owned-navigation-input";
const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0;
import {
  inputRef as ref,
  restoreInputRecord as restore,
  validManifest,
  INPUT_TREE_SCHEMA as treeSchema,
} from "./navigation-input-codec.mjs";
import { planNavigationInput, encodePlannedLeaf, assemblePlannedInput } from "./navigation-input-plan.mjs";
import { inputLeafRecipe } from "./navigation-input-leaf-codec.mjs";
import { retainInputRecords } from "./navigation-input-records.mjs";
import { readKeyedInputRows, keyedTree } from "./navigation-keyed-input-codec.mjs";
import { sourceFileInventory, sourceExtensionManifest } from "./navigation-source-extension-codec.mjs";

async function verifier() {
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const closure = await semanticModuleClosure(
    ["srcs/compiler/navigation/inputs/navigation-input-codec.mjs"],
    {
      root,
      packageLocks: ["srcs/package-lock.json"],
    },
  );
  return keyOf("NavigationInputWriter/1", closure.identity);
}
async function keyedVerifier() {
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const closure = await semanticModuleClosure(
    ["srcs/compiler/navigation/inputs/navigation-keyed-input-codec.mjs"],
    {
      root,
      packageLocks: ["srcs/package-lock.json"],
    },
  );
  return keyOf("KeyedNavigationInputWriter/1", closure.identity);
}
async function sourceExtensionVerifier() {
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const closure = await semanticModuleClosure(
    ["srcs/compiler/navigation/inputs/navigation-source-extension-codec.mjs"],
    {
      root,
      packageLocks: ["srcs/package-lock.json"],
    },
  );
  return keyOf("SourceExtensionInput/1", closure.identity);
}
const captureKind = (descriptor) =>
  descriptor.schema === "NavigationInputCapture/3"
    ? "owned-source-extension-input"
    : descriptor.schema === "NavigationInputCapture/2"
      ? "owned-keyed-navigation-input"
      : kind;
const currentVerifier = (descriptor) =>
  descriptor.schema === "NavigationInputCapture/3"
    ? sourceExtensionVerifier()
    : descriptor.schema === "NavigationInputCapture/2"
      ? keyedVerifier()
      : verifier();
export async function withNavigationInputStore(cache, run) {
  await mkdir(cache, { recursive: true });
  cache = await realpath(cache);
  const release = await acquireReader(cache, { purpose: "owned-navigation-input" }),
    directory = path.join(cache, "navigation-owned-v1");
  const store = new PackedProofStore(directory),
    memo = new ProofMemo(directory, { store });
  try {
    return await store.withLease(() => run(memo));
  } catch (error) {
    if (error.code === "PROOF_INTEGRITY")
      await atomicWrite(
        path.join(directory, "integrity-state.json"),
        canonical({
          schema: "OwnedNavigationIntegrity/1",
          status: "failed",
          failure: { operation: "navigation-input", message: error.message },
          recovery: "Explicit repair and a successful exclusive scrub are required.",
        }),
      );
    throw error;
  } finally {
    try {
      await store.close();
    } finally {
      await release();
    }
  }
}
const withStore = withNavigationInputStore;
function captureDescriptor(descriptor) {
  if (
    !["NavigationInputCapture/1", "NavigationInputCapture/2", "NavigationInputCapture/3"].includes(
      descriptor?.schema,
    ) ||
    !sha(descriptor.proof) ||
    !sha(descriptor.verifier)
  )
    throw Error("explicit completed navigation capture required");
  return {
    schema: descriptor.schema,
    root: structuredClone(ref(descriptor.root)),
    proof: descriptor.proof,
    verifier: descriptor.verifier,
  };
}
async function completedManifest(memo, descriptor, identity) {
  if (descriptor.verifier !== identity)
    throw Error("navigation input codec changed; capture revalidation required");
  const proof = await memo.lookup({
    kind: captureKind(descriptor),
    verifier: identity,
    inputs: { root: descriptor.root },
    accept: accepted(descriptor.root),
  });
  if (!proof || proof.key !== descriptor.proof) throw Error("navigation input has no completed writer proof");
  const bytes = await memo.store.get(descriptor.root);
  return { manifest: validManifest(JSON.parse(bytes)), bytes: bytes.length };
}
export async function navigationInputProjectionVerifier(kind = "records") {
  if (!["records", "leaf"].includes(kind)) throw Error("unknown input projection verifier");
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const closure = await semanticModuleClosure(
    [
      kind === "leaf"
        ? "srcs/compiler/navigation/inputs/navigation-input-leaf-codec.mjs"
        : "srcs/compiler/navigation/inputs/navigation-input-proof-codec.mjs",
    ],
    { root, packageLocks: ["srcs/package-lock.json"] },
  );
  return keyOf("NavigationInputProjection/1", closure.identity);
}
function accepted(root) {
  return (value) => value?.schema === "OwnedNavigationInput/1" && canonical(value.root) === canonical(root);
}
/** Capture all values synchronously before the first await. Subsequent caller
 * edits cannot race page IO or mutate this input. Individual records use the
 * canonical codec; no project-sized canonical string or clone is created. */
export async function captureNavigationInput(cache, facts) {
  const started = performance.now(),
    plan = planNavigationInput(facts),
    captureMs = performance.now() - started;
  return withStore(cache, async (memo) => {
    const objects = new Map(),
      leaves = {},
      completed = [];
    const projection = await navigationInputProjectionVerifier("leaf");
    for (const [section, input] of Object.entries(plan.sections)) {
      leaves[section] = [];
      for (const rows of input.leaves) {
        // Ordinary caller input still gets a full exact snapshot. Only issued
        // immutable record handles justify skipping unchanged leaf encoding.
        const reusable = plan.work.retainedRecords > 0,
          recipe = reusable
            ? inputLeafRecipe(
                section,
                rows.map((row) => row.ref),
                projection,
              )
            : null;
        const proof = recipe ? await memo.lookup(recipe) : null;
        if (proof) {
          leaves[section].push(proof.value.leaf);
          plan.work.reusedLeaves++;
          plan.work.reusedLeafRecords += rows.length;
          continue;
        }
        const bytes = encodePlannedLeaf(section, rows, plan.work),
          hash = digest(bytes),
          leaf = { hash, bytes: bytes.length, records: rows.length };
        objects.set(hash, bytes);
        leaves[section].push(leaf);
        if (recipe) completed.push({ recipe, leaf });
      }
    }
    const root = assemblePlannedInput(plan, leaves, objects);
    // Child bytes commit before the completed root proof. Failed writes never
    // produce a usable descriptor; retry can reuse their immutable pages.
    const entries = [...objects];
    for (let i = 0; i < entries.length; i += 64)
      await memo.store.publishMany(
        entries.slice(i, i + 64).map(([key, value]) => ({ kind: "objects", key, value })),
      );
    // Commit independent completed leaves in bounded batches, retaining the
    // store's transactional admission without one fsync per tiny receipt.
    for (let i = 0; i < completed.length; i += 64)
      await Promise.all(
        completed
          .slice(i, i + 64)
          .map(({ recipe, leaf }) =>
            memo.prove({ ...recipe, run: async () => ({ schema: "NavigationInputLeaf/2", leaf }) }),
          ),
      );
    const identity = await verifier(),
      proof = await memo.prove({
        kind,
        verifier: identity,
        inputs: { root },
        accept: accepted(root),
        run: async () => ({ schema: "OwnedNavigationInput/1", root }),
      });
    return {
      schema: "NavigationInputCapture/1",
      root,
      proof: proof.key,
      verifier: identity,
      counters: {
        ...plan.work,
        objects: objects.size,
        bytes: [...objects.values()].reduce((sum, bytes) => sum + bytes.length, 0),
        captureMs,
        totalMs: performance.now() - started,
        storage: { ...memo.store.metrics },
      },
    };
  });
}

async function loadTree(store, entry, section, consume, work, active = new Set(), retain = false) {
  ref(entry);
  if (active.has(entry.hash)) throw new ProofIntegrityError("cyclic input tree");
  active.add(entry.hash);
  const bytes = await store.get(entry),
    node = JSON.parse(bytes);
  work.inputPagesRead++;
  work.inputBytesRead += bytes.length;
  if (node.schema !== treeSchema || node.section !== section || !count(node.records))
    throw new ProofIntegrityError("input tree identity mismatch");
  if (node.kind === "keyed") {
    const encoded = await readKeyedInputRows(store, node, work),
      rows = encoded.map((row) => restore(row.encoded));
    if (retain)
      retainInputRecords(
        section,
        rows,
        encoded.map((row) => ({ hash: digest(row.text), bytes: Buffer.byteLength(row.text) })),
      );
    for (const row of rows) await consume(row);
  } else if (node.kind === "leaf") {
    if (!Array.isArray(node.rows) || node.rows.length !== node.records)
      throw new ProofIntegrityError("input leaf count mismatch");
    // The containing CAS leaf authenticates these exact encoded envelopes.
    // Issue immutable row handles only for consumers that request them. This
    // does not add another persisted proof or change semantic acceptance.
    const descriptions = retain
      ? node.rows.map((row) => {
          const text = canonical(row);
          return { hash: digest(text), bytes: Buffer.byteLength(text) };
        })
      : null;
    const rows = node.rows.map(restore);
    if (retain) retainInputRecords(section, rows, descriptions);
    for (const row of rows) await consume(row);
  } else if (node.kind === "branch") {
    if (!Array.isArray(node.children) || !node.children.length || node.children.length > 64)
      throw new ProofIntegrityError("invalid input branch");
    let count = 0;
    for (const child of node.children) {
      const actual = await loadTree(store, child, section, consume, work, active, retain);
      if (actual !== child.records) throw new ProofIntegrityError("input child count mismatch");
      count += actual;
    }
    if (count !== node.records) throw new ProofIntegrityError("input branch count mismatch");
  } else throw new ProofIntegrityError("unknown input tree kind");
  active.delete(entry.hash);
  return node.records;
}
async function materialize(
  store,
  manifest,
  work,
  names = ["files", "guides", "hovers", "occurrences", "symbols"],
  retain = false,
) {
  const facts = {};
  let actualScoped = false;
  for (const name of names) {
    if (!["files", "symbols", "occurrences", "hovers", "guides"].includes(name))
      throw Error("unknown navigation input section");
    const section = manifest.sections[name];
    if (!section) continue;
    const rows = [];
    const actual = await loadTree(
      store,
      section.tree,
      name,
      (row) => rows.push(row),
      work,
      new Set(),
      retain,
    );
    if (actual !== section.records) throw new ProofIntegrityError("input section count mismatch");
    if (name === "files") {
      if (
        rows.some((row) => !Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string") ||
        new Set(rows.map((row) => row[0])).size !== rows.length
      )
        throw new ProofIntegrityError("invalid file input records");
      facts.files = Object.fromEntries(rows);
      actualScoped = rows.some(([, file]) => Boolean(file?.semanticScope));
    } else facts[name] = rows;
  }
  if (names.includes("files") && actualScoped !== manifest.scoped)
    throw new ProofIntegrityError("input scope summary mismatch");
  if (names.includes("hovers") && manifest.hoverState === "null") facts.hovers = null;
  return facts;
}

/** Keep the input lease alive through assembly. A hot body proof may avoid
 * load() entirely. Only that authenticated descriptor, never mutable facts,
 * selects this fast path. */
export async function withNavigationInput(cache, descriptor, run) {
  const captured = captureDescriptor(descriptor),
    root = captured.root;
  return withStore(cache, async (memo) => {
    const { manifest, bytes } = await completedManifest(memo, captured, await currentVerifier(captured));
    const work = { inputManifestReads: 1, inputPagesRead: 0, inputBytesRead: bytes };
    let pending, retained;
    return run({
      identity: keyOf("OwnedNavigationInput/1", root),
      manifest,
      work,
      keyed: async () => {
        const nodes = {};
        for (const [section, value] of Object.entries(manifest.sections)) {
          const bytes = await memo.store.get(value.tree);
          work.inputPagesRead++;
          work.inputBytesRead += bytes.length;
          const node = JSON.parse(bytes);
          if (
            node.schema !== treeSchema ||
            node.kind !== "keyed" ||
            node.section !== section ||
            node.records !== value.records
          )
            return null;
          nodes[section] = node;
        }
        return {
          nodes,
          memo,
          tree: keyedTree(memo.store, (bytes) => {
            if (bytes) {
              work.inputPagesRead++;
              work.inputBytesRead += bytes.length;
            }
          }),
        };
      },
      sourceExtension: captured.schema === "NavigationInputCapture/3" ? manifest.sourceExtension : null,
      describeFiles: async () => {
        const proof = await memo.prove({
          kind: "owned-navigation-file-inventory",
          verifier: await sourceExtensionVerifier(),
          inputs: { section: manifest.sections.files },
          accept: (value) =>
            value?.schema === "NavigationFileInventory/1" && value.files && typeof value.files === "object",
          run: async () => ({
            schema: "NavigationFileInventory/1",
            files: sourceFileInventory((await materialize(memo.store, manifest, work, ["files"])).files),
          }),
        });
        work.fileInventoryReused = proof.status === "reused";
        return proof.value.files;
      },
      loadSection: async (name) => (await materialize(memo.store, manifest, work, [name]))[name],
      loadRetained: () => (retained ??= materialize(memo.store, manifest, work, undefined, true)),
      load: () => (pending ??= materialize(memo.store, manifest, work)),
    });
  });
}

const extensionFileTree = (base, added) => ({
  schema: treeSchema,
  kind: "branch",
  section: "files",
  records: base.fileCount + added.fileCount,
  children: [
    { ...base.sections.files.tree, records: base.fileCount },
    { ...added.sections.files.tree, records: added.fileCount },
  ],
});

/** New source-only files, not an arbitrary "unchanged" declaration. The base
 * is authenticated; membership/hash checks complete before issuing a root. */
export async function extendNavigationSources(cache, descriptor, files) {
  const base = captureDescriptor(descriptor),
    captured = structuredClone(files);
  const additions = sourceFileInventory(captured, { sourceOnly: true });
  if (!Object.keys(additions).length) return base;
  return withNavigationInput(cache, base, async (input) => {
    const inventory = await input.describeFiles();
    for (const name of Object.keys(additions))
      if (Object.hasOwn(inventory, name)) throw Error("source extension overwrites existing file: " + name);
    const added = await captureNavigationInput(cache, {
      files: captured,
      symbols: [],
      occurrences: [],
      guides: [],
    });
    return withStore(cache, async (memo) => {
      const before = (await completedManifest(memo, base, await currentVerifier(base))).manifest;
      const addition = (await completedManifest(memo, added, await currentVerifier(added))).manifest;
      const manifest = sourceExtensionManifest(before, addition, { base, added: captureDescriptor(added) });
      const tree = await memo.store.put(canonical(extensionFileTree(before, addition)));
      manifest.sections.files = { tree, records: manifest.fileCount };
      validManifest(manifest);
      const root = await memo.store.put(canonical(manifest)),
        identity = await sourceExtensionVerifier();
      const proof = await memo.prove({
        kind: "owned-source-extension-input",
        verifier: identity,
        inputs: { root },
        accept: accepted(root),
        run: async () => ({ schema: "OwnedNavigationInput/1", root }),
      });
      return { schema: "NavigationInputCapture/3", root, proof: proof.key, verifier: identity };
    });
  });
}

/** Internal writer: roots/counts are produced by the keyed merge's actual tree
 * operations under the same lease, never accepted as caller "unchanged" hints. */
export async function writeKeyedNavigationInput(memo, sections, { fileCount, scoped, hoverState, order }) {
  const selected = {};
  for (const [section, value] of Object.entries(sections)) {
    if (section === "hovers" && hoverState !== "array") continue;
    const tree = await memo.store.put(
      canonical({
        schema: treeSchema,
        kind: "keyed",
        section,
        records: value.records,
        root: value.root,
        ...(["hovers", "occurrences"].includes(section) ? { order } : {}),
      }),
    );
    selected[section] = { tree, records: value.records };
  }
  const manifest = validManifest({
    schema: "NavigationInputManifest/1",
    sections: selected,
    fileCount,
    scoped,
    hoverState,
  });
  const root = await memo.store.put(canonical(manifest)),
    identity = await keyedVerifier();
  const proof = await memo.prove({
    kind: "owned-keyed-navigation-input",
    verifier: identity,
    inputs: { root },
    accept: accepted(root),
    run: async () => ({ schema: "OwnedNavigationInput/1", root }),
  });
  return { schema: "NavigationInputCapture/2", root, proof: proof.key, verifier: identity };
}
