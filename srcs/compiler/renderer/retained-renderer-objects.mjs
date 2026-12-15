import { withPreparedMetadataScope } from "../article/regions/prepared-region-memo-store.mjs";
import { readMinimapFragmentPackState } from "../minimap/source/minimap-fragment-pack.mjs";
import { validNativeProgramReferences } from "../minimap/browser/minimap-program-reference.mjs";
import { navigationBundleRetainer } from "../navigation/recovery/navigation-bundle-retention.mjs";
import { authenticateStoredSourceMetadata } from "../source/metadata/source-metadata-reference.mjs";
/** Typed renderer roots for budget eviction of the shared derived cache.
 * Node heads are disposable; successful outputs and captured development
 * recipes are not. Use the production codecs to authenticate their closure. */
import path from "node:path";
import os from "node:os";
import { readFile, readdir, realpath } from "node:fs/promises";
import { deserialize } from "node:v8";
import { gunzipSync } from "node:zlib";
import { isDeepStrictEqual } from "node:util";
import { canonical, keyOf } from "../storage/content-identity.mjs";
import { retainAcceptedArticleSearch } from "../article/search/article-search-store.mjs";
import { openArticleDeliveryPlan } from "../article/article-delivery-store.mjs";
import { UnitDeliveryReader } from "../article/units/unit-delivery-reader.mjs";
import { openDocumentPlanReference } from "../article/units/persistent-unit-plan.mjs";
import { ContentStore, digest } from "../storage/store.mjs";
import { outputInputRegistrations } from "../command/inputs/command-output-input-pins.mjs";
import { retainCompletedStages, retainCompletedNativeStages } from "../output/completed-stage-retention.mjs";
import { readDocumentArtifact } from "../document/input/document-cache.mjs";
import { semanticPayloads } from "../semantic/article/semantic-contributions.mjs";
import { readSemanticBlock } from "../semantic/blocks/semantic-block-ir.mjs";
import { createStructuredProseReader } from "../document/domain/structured-prose-group.mjs";
import { preparedMetadataTuple } from "../article/units/prepared-unit-metadata.mjs";
import { readPreparedWebUnit } from "../article/regions/prepared-web-unit.mjs";
import { materializeBodyTree } from "../document/page/document-body-tree.mjs";
import { visitSearchProjectionResources } from "../search/projection/search-projection-resources.mjs";
import { joinReceiptMetadata } from "../output/receipts/receipt-metadata.mjs";
import { navigationInventoryTree } from "../navigation/recovery/navigation-resource-inventory.mjs";
import { navigationRecordCatalogTree } from "../navigation/records/navigation-record-plan.mjs";
import {
  logicalOutputEntries,
  applicationOutputEntries,
} from "../logical/storage/logical-output-entries.mjs";
import { logicalRangeRows } from "../../src/shared/logical/logical-range.mjs";
import { readStoredLogicalRange } from "../logical/storage/logical-range-store.mjs";
import { logicalRecordRows } from "../logical/storage/logical-record-store.mjs";
import {
  visitClosedContributionProducts,
  closedContributionNodeKey,
} from "../article/catalog/closed-contribution-directory.mjs";
import { visitLogicalMountGroupResources } from "../logical/composition/logical-mount-groups.mjs";
import { decodeContentPayloadPackState } from "../content/payload/content-payload-state.mjs";
import { visitPayloadOwnership } from "../content/payload/content-payload-ownership.mjs";
import { readContentReadingSemanticProduct } from "../content/reading/content-reading-semantic-product.mjs";
import { readContentReadingGroupProduct } from "../content/reading/content-reading-group-product.mjs";
import { IndexTree } from "../index/index-tree.mjs";
import {
  logicalAddressIndexValid,
  logicalAddressLimitsFor,
} from "../../src/shared/logical/logical-addresses.mjs";
import { unwrapPayload } from "../../scripts/page/payload-script.mjs";
import { readNativeSourceProgram } from "../logical/source/logical-native-source-reader.mjs";
import { visitNativeSourceProgram } from "../logical/source/logical-native-source-resources.mjs";
const hex = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const missing = (error) => {
  if (error.code === "ENOENT") return null;
  throw error;
};
const record = (value) => value && typeof value === "object" && !Array.isArray(value);

export function retainedRendererObjects(shared, options) {
  return withPreparedMetadataScope(() => collectRetainedRendererObjects(shared, options));
}
async function collectRetainedRendererObjects(
  shared,
  { states, projectRoot, allowScoped = false, outputRoot, onVisit, checkpoint } = {},
) {
  shared = await realpath(shared);
  if (
    (path.basename(shared) !== "shared" && !(allowScoped && /^[a-f0-9]{16}$/u.test(path.basename(shared)))) ||
    path.basename(path.dirname(shared)) !== "compiler"
  )
    throw Error("invalid renderer root");
  const store = new ContentStore(shared),
    objects = new Set(),
    looseObjects = new Set(),
    preparedMetadata = new Map(),
    unitPlanObjects = new Map(),
    completedNodes = new Map(),
    evidence = [],
    outputs = new Set(),
    pending = [];
  // A completed typed reference has already contributed its entire closure.
  // Include validation context in the key: sharing bytes cannot waive a
  // different source, comment policy or delivery binding. Keep identities,
  // not decoded documents or a process-wide cache, and remember successes only.
  const completed = new Set();
  const work = { visits: 0, reused: 0, reads: store.readMetrics, byteHits: 0 };
  // A collector is the only consumer on this worker. Authenticate the bytes
  // directly, without publishing pathname witnesses. Keep a bounded private
  // copy for overlapping range, delivery and search walks in this pass.
  const copies = new Map();
  let resident = 0;
  const read = async (hash) => {
    checkpoint?.();
    const hit = copies.get(hash);
    if (hit) {
      work.byteHits++;
      return Buffer.from(hit);
    }
    const bytes = await store.getAuthenticated(hash, { dedicatedReader: true });
    if (bytes && bytes.length <= 1024 * 1024) {
      const charge = bytes.length + 256;
      if (resident + charge > 64 * 1024 * 1024) {
        copies.clear();
        resident = 0;
      }
      copies.set(hash, Buffer.from(bytes));
      resident += charge;
    }
    return bytes;
  };
  const once = async (kind, identity, operation) => {
    checkpoint?.();
    const key = keyOf(kind, identity);
    if (completed.has(key)) {
      work.reused++;
      return;
    }
    await operation();
    completed.add(key);
    if (++work.visits % 1024 === 0) onVisit?.(work.visits);
  };
  const get = async (hash) => {
    if (!hex(hash)) throw Error("invalid retained renderer object");
    const bytes = await read(hash);
    if (!bytes)
      throw Object.assign(Error("missing retained renderer object: " + hash), {
        code: "RENDERER_OBJECT_MISSING",
      });
    objects.add(hash);
    looseObjects.add(hash);
    return bytes;
  };
  const mark = async (hash) => {
    if (!hex(hash)) throw Error("invalid retained renderer object");
    if (!looseObjects.has(hash)) await get(hash);
  };
  // Range readers share the existing per-store byte budget throughout this
  // collection. A fresh wrapper at each reference defeats that reuse.
  const retainedStore = { get };
  const bundleRetention = navigationBundleRetainer(get);
  const json = async (hash) => JSON.parse(await get(hash));
  const file = async (name) => {
    checkpoint?.();
    const bytes = await readFile(name).catch(missing);
    if (!bytes) return null;
    if ((await realpath(name)) !== name) throw Error("redirected renderer evidence");
    evidence.push({ file: name, digest: digest(bytes) });
    return JSON.parse(bytes);
  };
  const map = async (value) => {
    if (!record(value)) throw Error("invalid retained output manifest");
    for (const hash of Object.values(value)) await mark(hash);
  };
  const manifest = async (owner, field, stateFile) => {
    if (!owner) return;
    const descriptor = owner[field + "Parts"];
    if (descriptor !== undefined) {
      if (descriptor?.version !== 1 || !Array.isArray(descriptor.parts) || owner[field] !== undefined)
        throw Error("unknown output parts");
      for (const part of descriptor.parts) {
        if (typeof part !== "string") {
          await map(part);
          continue;
        }
        if (!/^[a-f0-9]{64}\.json$/u.test(part)) throw Error("invalid output part");
        const target = path.join(stateFile + ".parts", part),
          value = await file(target);
        if (!value || evidence.at(-1).digest + ".json" !== part) throw Error("corrupt output part");
        await map(value);
      }
    } else if (owner[field] !== undefined) await map(owner[field]);
  };
  const semantic = (part, prose) =>
    once("semantic", part, async () => {
      if (part.kind === "block") await readSemanticBlock(retainedStore, part);
      else if (part.kind === "literal")
        await (prose ?? createStructuredProseReader(retainedStore)).verify(part);
      else throw Error("unknown semantic part");
    });
  // Unit-plan readers authenticate structure. Entries additionally own cached
  // prepared envelopes and navigation resources, which the ordering reader does
  // not need to open during normal rendering.
  const readPreparedMetadata = async (reference, fields, options) => {
    const bytes = await store.readPreparedMetadata(reference, fields, options);
    const used = fields.filter((field) => bytes?.[field]);
    if (used.length) {
      const tuple = preparedMetadataTuple(reference);
      let descriptor = preparedMetadata.get(tuple.key);
      if (!descriptor) {
        descriptor = {
          reference: {
            analysis: reference.analysis,
            facts: reference.facts,
            presentation: reference.presentation,
            ...(reference.delivery ? { delivery: reference.delivery } : {}),
          },
          fields: new Set(),
        };
        preparedMetadata.set(tuple.key, descriptor);
      }
      for (const field of used) descriptor.fields.add(field);
      // Logical anchor only; migration must not assume this has a loose path.
      objects.add(reference.analysis);
    }
    return bytes;
  };
  const metadataStore = { get, readPreparedMetadata };
  const deliveryReader = new UnitDeliveryReader(
    { ...metadataStore, file: (hash) => store.file(hash) },
    { maxBytes: 0 },
  );
  const prepared = (ref) =>
    once("prepared", ref, async () => {
      await readPreparedWebUnit(metadataStore, ref, { compatibleAnalysis: true });
      if (ref.delivery) await deliveryReader.verify(ref);
    });
  const delivery = (reference, identity) =>
    once("delivery", [reference, identity], async () => {
      const directory = await openArticleDeliveryPlan(retainedStore, reference, identity);
      await directory.authenticate({
        onUnit: async (row) => {
          await prepared(row.reference);
          if (row.block) await semantic(row.block);
        },
      });
    });
  const inspectDocument = (bytes) => {
    let value;
    try {
      value = JSON.parse(bytes);
    } catch {
      return bytes;
    }
    if (value?.kind === "unit" && [1, 3].includes(value.version) && value.entry) {
      const entry = value.entry;
      pending.push(async (prose) => {
        await semantic(entry.block, prose);
        await map(entry.symbolOutputs);
        if (entry.prepared) {
          // A catalogue may keep a prepared-analysis hint after its derived
          // bytes have been retired. Required delivery references below still
          // authenticate their entire closure independently.
          try {
            await prepared(entry.prepared.reference);
          } catch (error) {
            if (error.code !== "RENDERER_OBJECT_MISSING") throw error;
          }
        }
      });
    }
    if (
      [3, 4, 5].includes(value?.version) &&
      [1, 2].includes(value.planVersion) &&
      value.baseline?.citationOutputs
    )
      pending.push(() => map(value.baseline.citationOutputs));
    return bytes;
  };
  const documentStore = {
    root: shared,
    get: async (hash) => inspectDocument(await get(hash)),
    onPlanObject: ({ identity, hash, bytes }) => {
      let retained = unitPlanObjects.get(identity);
      if (!retained) {
        retained = new Set();
        unitPlanObjects.set(identity, retained);
      }
      retained.add(hash);
      inspectDocument(bytes);
    },
  };
  const document = (reference, value) =>
    once("document", [reference, value.task.hash, value.task.commentReview ?? "strict"], async () => {
      const prose = createStructuredProseReader(retainedStore);
      const doc = await readDocumentArtifact(documentStore, reference, {
        sourceDigest: value.task.hash,
        commentReview: value.task.commentReview ?? "strict",
      });
      if (doc.documentPlanReference) {
        // Native-only units can own cache objects without supplying a public
        // unit projection. Trace the persisted plan before counting its bytes.
        const plan = await openDocumentPlanReference(documentStore, doc.documentPlanReference);
        await plan.reader.verify();
        for await (const _ of plan.sectionRows()) {
          /* The section reader authenticates and marks the directory pages. */
        }
      }
      if (doc.storageVersion === 2) await materializeBodyTree(retainedStore, doc.body);
      else if (doc.storageVersion === 3) {
        for (const part of semanticPayloads(doc.semanticDocument)) await semantic(part, prose);
      } else throw Error("unknown document artifact");
      for (let index = 0; index < pending.length; index++) await pending[index](prose);
      pending.length = 0;
    });
  const capsule = (ref) =>
    once("capsule", ref, async () => {
      if (ref?.version !== 1) throw Error("unknown development capsule reference");
      let value = deserialize(await get(ref.body));
      if (
        ![1, 2, 3].includes(value?.version) ||
        value.task?.hash !== ref.sourceDigest ||
        value.task?.sourcePath !== ref.sourcePath ||
        value.task?.relative !== ref.relative
      )
        throw Error("invalid development capsule");
      if (value.version === 2 || value.version === 3) {
        if (value.kind !== "development-document" || !hex(value.compilation))
          throw Error("invalid development capsule header");
        const recipe = deserialize(await get(value.compilation));
        if (
          recipe?.version !== 1 ||
          recipe.kind !== "development-compilation" ||
          recipe.source !== value.source ||
          !record(recipe.task) ||
          Object.entries(value.task).some(([key, item]) => !isDeepStrictEqual(recipe.task[key], item)) ||
          [
            "kit",
            "frontKey",
            "domainKey",
            "webKey",
            "codeKey",
            "regionKey",
            "analysisKey",
            "preparedKey",
            "pageKey",
            ...(value.version === 3 ? ["syntaxKey", "minimapImplementation"] : []),
          ].some((key) => !isDeepStrictEqual(recipe[key], value[key]))
        )
          throw Error("invalid development compilation identity");
        value = { ...recipe, baseline: value.baseline };
      }
      if (value.source !== ref.sourceDigest) throw Error("invalid development source identity");
      await get(value.source);
      if (value.task.sourceMetadataReference) {
        if (
          value.task.sourceMetadata != null ||
          value.task.sourceMetadataHash !== value.task.sourceMetadataReference.sourceHash
        )
          throw Error("ambiguous development source metadata");
        await authenticateStoredSourceMetadata(retainedStore, value.task.sourceMetadataReference, {
          sourceHash: value.task.sourceMetadataHash,
        });
      }
      if (value.sharedResources)
        for (const [kind, name] of Object.entries(value.sharedResources)) {
          if (kind === "fonts") {
            const match = /^_assets\/([a-f0-9]{64})\.bin$/u.exec(name);
            if (!match) throw Error("unknown development font directory");
            await once("reader-font-directory", match[1], async () => {
              const fonts = await json(match[1]);
              if (fonts.version !== 1 || !record(fonts.resources))
                throw Error("invalid development font directory");
              for (const [file, hash] of Object.entries(fonts.resources)) {
                if (
                  !hex(hash) ||
                  !/^[a-f0-9]{64}\.(?:woff2|bin)$/u.test(file) ||
                  !file.startsWith(hash + ".")
                )
                  throw Error("invalid development font resource");
                await mark(hash);
              }
            });
            continue;
          }
          const match = /^_assets\/([a-f0-9]{64})\.(css|js)$/u.exec(name);
          if (!match) throw Error("unknown development shared resource");
          await get(match[1]);
        }
      if (value.assets?.fontOutputs) await map(value.assets.fontOutputs);
      if (value.baseline) {
        if (
          !hex(value.baseline.document) ||
          Object.keys(value.baseline).some(
            (key) => !["document", "articleDelivery", "syntax", "pageTemplate"].includes(key),
          )
        )
          throw Error("unknown development baseline");
        if (value.baseline.syntax) {
          const syntax = value.baseline.syntax;
          if (
            syntax.version !== 1 ||
            !hex(syntax.body) ||
            !hex(syntax.implementation) ||
            syntax.sourceDigest !== ref.sourceDigest ||
            (value.syntaxKey !== undefined && syntax.implementation !== value.syntaxKey) ||
            !Number.isSafeInteger(syntax.sourceBytes) ||
            syntax.sourceBytes < 0
          )
            throw Error("invalid development syntax reference");
          // Syntax bodies belong to their per-document packed cache, not CAS.
          // Eviction intentionally permits a normal syntax miss/reparse.
        }
        await document(value.baseline.document, value);
        if (value.baseline.articleDelivery) {
          const reference = value.baseline.articleDelivery;
          await delivery(reference, {
            document: ref.sourcePath,
            sourceDigest: ref.sourceDigest,
            implementation: value.articleKey ?? value.pageKey,
            ...(value.analysisKey ? { analysisKey: value.analysisKey } : {}),
            artifact: value.baseline.document,
          });
        }
        if (value.baseline.pageTemplate) {
          const locator = value.baseline.pageTemplate;
          if (
            locator.version !== 1 ||
            !hex(locator.body) ||
            locator.compiled !== value.baseline.document ||
            !hex(locator.algorithmKey) ||
            !record(locator.parameters) ||
            locator.identity !== keyOf("page-template-slots/v1", locator.compiled, locator.parameters) ||
            locator.articleDeliveryIdentity?.artifact !== value.baseline.document ||
            locator.articleDeliveryIdentity.sourceDigest !== ref.sourceDigest ||
            locator.articleDeliveryIdentity.implementation !== (value.articleKey ?? value.pageKey)
          )
            throw Error("invalid development page template binding");
          const template = await json(locator.body);
          if (
            canonical(template.articleDelivery ?? null) !== canonical(value.baseline.articleDelivery ?? null)
          )
            throw Error("development page directory binding mismatch");
          await mark(template.template);
          await mountGroups(template.mountGroups);
          if (template.sourceProduct)
            await retainSourceProduct(template.sourceProduct.body, template.sourceProduct);
          for await (const [, body] of logicalOutputEntries(retainedStore, template.payloadDirectory))
            await mark(body);
          if (template.projection) await search(template.projection);
          if (locator.contentPacks) await contentPacks(locator.contentPacks);
        }
      }
    });
  const search = (ref) => once("search", ref, () => visitSearchProjectionResources(retainedStore, ref));
  const contentPacks = (body) =>
    once("content-payload-state", body, async () => {
      const packing = decodeContentPayloadPackState(await json(body));
      if (!packing) throw Error("invalid retained content packing state");
      if (packing.ownership) await visitPayloadOwnership(retainedStore, packing.ownership);
      if (packing.reading) await retainReading(packing.reading, { page: packing.page });
      const read = (ref) => readStoredLogicalRange(retainedStore, ref);
      if (packing.version === 2)
        for await (const _ of logicalRangeRows(packing.packs, read)) {
          // The current public outputs own complete physical packs. Only this
          // private membership directory is needed to reuse them after GC;
          // logical member hashes must not pin duplicate loose payloads.
        }
      if (packing.directory)
        for await (const [, resource] of logicalOutputEntries(retainedStore, packing.directory.outputs))
          await mark(resource);
      if (packing.mounts) {
        if (packing.mounts.rows) {
          if (packing.mounts.rows.semantic)
            await retainSemanticReading(packing.mounts.rows.semantic, { page: packing.page });
          for await (const [, resource] of logicalOutputEntries(retainedStore, packing.mounts.rows.outputs))
            await mark(resource);
          if (packing.mounts.rows.semanticOutputs)
            for await (const [, resource] of logicalOutputEntries(
              retainedStore,
              packing.mounts.rows.semanticOutputs,
            ))
              await mark(resource);
          for (const field of [
            "sharedEntries",
            "sharedOutputs",
            "segments",
            "placementValues",
            "deliverySegments",
          ])
            if (packing.mounts.rows[field])
              for await (const _ of logicalRangeRows(packing.mounts.rows[field], read)) {
                // Reuse receipts own their metadata pages. Semantic outputs
                // retain private row products; public outputs own delivery.
              }
        }
        for await (const _ of logicalRangeRows(packing.mounts.entries, read)) {
          // Current group receipts name their public metadata through outputs.
        }
        for await (const [, resource] of logicalOutputEntries(retainedStore, packing.mounts.outputs))
          await mark(resource);
      }
    });
  const mountGroups = (root) =>
    root &&
    once("logical-mount-groups", root, () =>
      visitLogicalMountGroupResources(retainedStore, root, { onOutput: (_, body) => mark(body) }),
    );
  const retainSemanticReading = async (reference, expected) => {
    const product = await readContentReadingSemanticProduct(retainedStore, reference, expected);
    completedNodes.set(reference.key, reference.result);
    return once("native-reading-semantics", reference.result, async () => {
      for (const field of ["source", "segments", "sharedEntries", "placementValues"])
        for await (const { value } of logicalRangeRows(product[field], (ref) =>
          readStoredLogicalRange(retainedStore, ref),
        )) {
          if (field === "segments") for (const [hash] of value.members) await mark(hash);
        }
      for await (const [, hash] of logicalOutputEntries(retainedStore, product.semanticOutputs))
        await mark(hash);
    });
  };
  const retainReading = async (reference, expected) => {
    const { product } = await readContentReadingGroupProduct(retainedStore, reference);
    if (expected?.page !== undefined && product.page !== expected.page)
      throw Error("retained reading groups belong to a different page");
    completedNodes.set(reference.key, reference.result);
    return once("content-reading-groups", reference.result, async () => {
      if (product.inputs.manifest) {
        const manifest = await json(product.inputs.manifest);
        if (logicalAddressIndexValid(manifest.index))
          await once("reading-native-index", manifest.index, async () => {
            // Future authority rebinding compares this completed manifest's
            // index structure. Reading groups can outlive the source envelope;
            // own radix pages explicitly, without retaining external values or
            // the native bodies those values address.
            const root = manifest.index.root,
              tree = new IndexTree(
                { get: async (hash) => gunzipSync(unwrapPayload(await get(hash))) },
                logicalAddressLimitsFor(root),
              ),
              pending = [root];
            while (pending.length) {
              const node = await tree.inspect({ ...pending.pop(), layout: root.layout });
              if (node.kind === "branch") pending.push(...node.children);
            }
          });
      }
      await mountGroups(product.groups);
      if (product.scopes)
        for await (const _ of logicalRangeRows(product.scopes, (ref) =>
          readStoredLogicalRange(retainedStore, ref),
        )) {
          // Scope records bind completed local products; their public resource
          // bytes remain owned by source outputs and the reading closure below.
        }
      for await (const [, body] of logicalOutputEntries(retainedStore, product.outputs)) await mark(body);
    });
  };
  const retainNativeSource = async (reference, expected) => {
    const value = await readNativeSourceProgram(retainedStore, reference);
    if (
      expected &&
      (value.source !== expected.source ||
        expected.node !==
          keyOf(
            "compiler-node/v1",
            "native-source-program",
            1,
            { input: value.input, source: value.source },
            [value.implementation],
          ))
    )
      throw Error("retained native source differs");
    if (reference.locator) {
      // The published source keeps its completed lookup after a later request
      // replaces the preparation slot. readNativeSourceProgram authenticated
      // this locator against the actual source recipe and result body above.
      await mark(reference.locator.result);
      completedNodes.set(reference.locator.key, reference.locator.result);
    }
    return once("native-source-program", reference.body, () =>
      visitNativeSourceProgram(retainedStore, reference, {
        onResource: mark,
        onPrepared: async (row) => {
          await prepared(row.reference);
          await semantic(row.block);
        },
        onProgram: async (program) => {
          if (program.locator) {
            const result = await json(program.locator.result);
            if (
              result.body !== program.body ||
              result.nodes !== program.nodes ||
              canonical(result.storage ?? null) !== canonical(program.storage ?? null)
            )
              throw Error("retained native program differs");
            completedNodes.set(program.locator.key, program.locator.result);
          }
        },
      }),
    );
  };
  const retainSourceProduct = async (body, expected) => {
    const placed = await json(body);
    if (
      ![1, 2].includes(placed.version) ||
      placed.kind !== "placed-logical-source" ||
      (expected.identity !== undefined && placed.identity !== expected.identity) ||
      placed.placement?.source !== expected.source ||
      placed.placement.page !== expected.page ||
      (expected.node !== undefined &&
        expected.node !==
          keyOf(
            "compiler-node/v1",
            "placed-logical-source",
            placed.version,
            { identity: placed.identity },
            [],
          ))
    )
      throw Error("retained source projection differs");
    return once("placed-logical-source", body, async () => {
      const source = await json(placed.source);
      if (
        ![1, 2].includes(source.version) ||
        source.kind !== "logical-source-projection" ||
        source.source !== placed.placement.source
      )
        throw Error("retained source input differs");
      await document(source.document, { task: { hash: source.digest, commentReview: source.commentReview } });
      await retainNativeContent(placed.content);
      await search(placed.content.projection);
    });
  };
  const retainContribution = async (product, entry) => {
    if (entry.locator) {
      const locator = entry.locator;
      if (
        product.kind !== "closed-contribution-product" ||
        !hex(locator.key) ||
        !hex(locator.result) ||
        locator.key !== closedContributionNodeKey(product) ||
        (await json(locator.result)).body !== entry.body
      )
        throw Error("retained contribution locator differs");
      completedNodes.set(locator.key, locator.result);
    }
    return once("closed-contribution-product", entry.body, async () => {
      if (product.prepared?.row) {
        await prepared(product.prepared.row.reference);
        await semantic(product.prepared.row.block);
      }
      if (product.kind === "closed-contribution-product") {
        await mark(product.content.document.manifest);
        await mountGroups(product.content.document.mountGroups);
        for await (const [, body] of logicalOutputEntries(retainedStore, product.content.document.outputs))
          await mark(body);
        await search(product.content.search.projection);
      } else if (product.kind !== "source-structure-contribution")
        throw Error("unknown retained contribution product");
    });
  };
  const retainNativeContent = async (content) => {
    await mark(content.document.manifest);
    await mountGroups(content.document.mountGroups);
    // The paired index output root is compiler-private completed metadata.
    // Keep its hierarchy explicitly as well as the current public closure.
    for (const root of [
      content.outputs,
      content.document.outputs,
      content.routerIndexOutputs?.outputs,
    ].filter(Boolean))
      for await (const [, body] of logicalOutputEntries(retainedStore, root)) await mark(body);
    if (content.applicationOutputs)
      for await (const [, body] of applicationOutputEntries(retainedStore, content.applicationOutputs))
        await mark(body);
    const read = (ref) => readStoredLogicalRange(retainedStore, ref);
    if (content.document.nativeSources)
      for await (const { value } of logicalRangeRows(content.document.nativeSources, read))
        await retainNativeSource(value);
    for (const root of [content.palette, content.document.members])
      if (root)
        for await (const _ of logicalRangeRows(root, read)) {
          /* authenticated closure */
        }
    if (content.document.projections)
      for await (const _ of logicalRecordRows(retainedStore, content.document.projections)) {
        /* authenticated fields */
      }
    if (content.document.contributions)
      await visitClosedContributionProducts(
        retainedStore,
        content.document.contributions,
        retainContribution,
      );
    for (const root of [content.document.searchProducts, content.document.memberOutline].filter(Boolean))
      for await (const _ of logicalRangeRows(root, read)) {
        /* private current directories */
      }
    if (content.placedSources)
      for await (const { value } of logicalRangeRows(content.placedSources, read)) {
        await retainSourceProduct(value.body, {
          source: value.key,
          identity: value.identity,
          page: content.projection.relative,
        });
      }
  };
  const collection = async (value, stateFile) => {
    if (value.symbolOutputScope?.version === 4)
      for (const saved of Object.values(value.symbolOutputScope.projects))
        await bundleRetention.project(saved);
    await manifest(value, "outputs", stateFile);
    await manifest(value, "symbolRootOutputs", stateFile);
    if (value.symbolRootOutputsPart) {
      const name = value.symbolRootOutputsPart;
      if (!/^[a-f0-9]{64}\.json$/u.test(name)) throw Error("invalid symbol output part");
      const data = await file(path.join(stateFile + ".parts", name));
      if (!data || evidence.at(-1).digest + ".json" !== name) throw Error("corrupt symbol output part");
      await map(data);
    }
    for (const doc of Object.values(value.docs ?? {})) {
      await manifest(doc, "outputs", stateFile);
      await manifest(doc, "symbolOutputs", stateFile);
      if (doc.navigationExtras) {
        await map(doc.navigationExtras.outputs);
        await mark(doc.navigationExtras.inventory);
      }
      if (doc.search) await search(doc.search);
      if (doc.articleSearch)
        await retainAcceptedArticleSearch(
          {
            root: shared,
            get: async (hash) => {
              const bytes = await read(hash);
              if (bytes) objects.add(hash);
              return bytes;
            },
          },
          doc.articleSearch,
          {
            onObject: ({ identity, hash }) => {
              let retained = unitPlanObjects.get(identity);
              if (!retained) {
                retained = new Set();
                unitPlanObjects.set(identity, retained);
              }
              retained.add(hash);
            },
          },
        );
      if (doc.documentArtifact)
        await document(doc.documentArtifact, {
          task: { hash: doc.sourceHash, commentReview: value.commentPolicy?.mode ?? "strict" },
        });
      if (doc.pageTemplate) {
        const locator = doc.pageTemplate,
          nativeContent = locator.kind === "native-content",
          contentIdentity = nativeContent ? locator.content : locator.compiled;
        if (
          locator.version !== 1 ||
          !hex(locator.body) ||
          (nativeContent
            ? !hex(locator.content) || doc.documentArtifact !== undefined
            : locator.compiled !== doc.documentArtifact) ||
          !hex(locator.algorithmKey) ||
          !record(locator.parameters) ||
          locator.identity !== keyOf("page-template-slots/v1", contentIdentity, locator.parameters) ||
          (!nativeContent &&
            (!record(locator.articleDeliveryIdentity) ||
              locator.articleDeliveryIdentity.sourceDigest !== doc.sourceHash ||
              locator.articleDeliveryIdentity.artifact !== doc.documentArtifact ||
              locator.articleDeliveryIdentity.implementation !==
                (locator.articleKey ?? locator.algorithmKey)))
        )
          throw Error("invalid retained page template locator");
        const template = await json(locator.body);
        await mountGroups(template.mountGroups);
        if (template.sourceProduct)
          await retainSourceProduct(template.sourceProduct.body, template.sourceProduct);
        if (nativeContent) {
          const content = await json(template.nativeContent);
          await retainNativeContent(content);
        }
        if (locator.contentPacks) await contentPacks(locator.contentPacks);
        await mark(template.template);
        if (template.payloadDirectory !== undefined) {
          for await (const [, body] of logicalOutputEntries(retainedStore, template.payloadDirectory))
            await mark(body);
        } else await map(template.payloads);
        if (template.projection) await search(template.projection);
        if (canonical(template.articleDelivery ?? null) !== canonical(doc.articleDelivery ?? null))
          throw Error("retained page directory binding mismatch");
        if (doc.articleDelivery) {
          await delivery(doc.articleDelivery, locator.articleDeliveryIdentity);
        }
      }
      if (doc.sourceProofMetadata) {
        const metadata = doc.sourceProofMetadata;
        if (metadata.version !== 1 || !hex(metadata.sourceHash))
          throw Error("invalid retained source metadata binding");
        await authenticateStoredSourceMetadata(retainedStore, metadata.reference, {
          sourceHash: metadata.sourceHash,
        });
      }
    }
  };
  // Capture stamp references as soon as the output becomes known, before
  // traversing its document graph. Destination locators can be attached at
  // capture time, before a publisher creates a ledger. Production authorities
  // copy sources into their own CAS. Local legacy sources are always traced.
  const stamps = new Set();
  const destinations = new Set();
  const registerOutput = async (output) => {
    if (outputs.has(output)) return;
    outputs.add(output);
    const local = await file(path.join(output, ".build-stamp.json"));
    if (!local) return;
    stamps.add(local);
    for (const [identity, ref] of Object.entries(local.publicationDestinations ?? {})) {
      if (ref.version !== 1 || typeof ref.file !== "string" || !path.isAbsolute(ref.file))
        throw Error("invalid publication destination reference");
      if (destinations.has(ref.file)) continue;
      const authority = await file(ref.file);
      if (!authority && hex(identity) && Object.keys(ref).sort().join(",") === "file,version") {
        const directory = path.resolve(
          process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state"),
          "airi-docs/publications",
        );
        if (
          ref.file === path.join(directory, identity + ".json") &&
          (await realpath(directory)) === directory &&
          shared !== path.join(directory, "compiler/shared")
        ) {
          work.unpublishedDestinations = (work.unpublishedDestinations ?? 0) + 1;
          continue;
        }
      }
      if (!authority) throw Error("missing publication destination authority");
      stamps.add(authority);
      destinations.add(ref.file);
    }
  };
  if (projectRoot) {
    const directory = path.join(projectRoot, ".cache/command-inputs");
    if (await realpath(directory).catch(missing))
      for (const registration of await outputInputRegistrations({ root: projectRoot, directory })) {
        await registerOutput(registration.output);
        evidence.push(...registration.evidence);
        await retainCompletedStages({
          registration,
          shared,
          get,
          mark,
          evidence,
          nodes: completedNodes,
          retainSource: retainSourceProduct,
          retainNativeSource,
          retainContribution,
          retainReading,
          retainSemanticReading,
        });
      }
  }
  const compiler = path.dirname(shared);
  const names =
    states ??
    (await readdir(compiler, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && /^[a-f0-9]{16}$/u.test(entry.name))
      .flatMap((entry) =>
        ["state.json", "cli-state.json"].map((name) => path.join(compiler, entry.name, name)),
      );
  for (const stateFile of names) {
    const state = await file(stateFile);
    if (!state) continue;
    if ((state.artifactRoot ?? path.dirname(stateFile)) !== shared) {
      const output = state.outputRoot ?? state.commandInputs?.output;
      if (
        typeof output === "string" &&
        path.resolve(output) === output &&
        digest(output).slice(0, 16) === path.basename(path.dirname(stateFile))
      )
        await registerOutput(output);
      continue;
    }
    if (
      state.version !== 1 ||
      (state.abi !== undefined && state.abi !== "document-compiler/3") ||
      !record(state.collections)
    )
      throw Error("unknown renderer receipt");
    const output = state.outputRoot ?? state.commandInputs?.output ?? outputRoot;
    if (typeof output !== "string" || path.resolve(output) !== output)
      throw Error("unmapped shared renderer output");
    // A detached receipt may keep its authenticated closure alive. Only a
    // canonical control can register an additional output path for collection.
    if (digest(output).slice(0, 16) === path.basename(path.dirname(stateFile))) await registerOutput(output);
    else if (
      state.audience !== "local" ||
      state.commandInputs?.output !== output ||
      state.commandInputs.origin !== projectRoot
    )
      throw Error("unmapped shared renderer output");
    await joinReceiptMetadata(
      state,
      async (name) => {
        const target = path.join(stateFile + ".parts", name);
        const bytes = await readFile(target);
        if ((await realpath(target)) !== target) throw Error("redirected renderer evidence");
        const hash = digest(bytes);
        if (hash + ".json" !== name) throw Error("corrupt receipt metadata part");
        evidence.push({ file: target, digest: hash });
        return JSON.parse(bytes);
      },
      "publication",
    );
    if (state.root?.navigationBundles?.artifact)
      await bundleRetention.generation(state.root.navigationBundles.artifact);
    await manifest(state.root, "outputs", stateFile);
    for (const value of Object.values(state.collections)) await collection(value, stateFile);
    if (state.navigationDelivery) {
      const delivery = state.navigationDelivery;
      if (
        ![1, 2].includes(delivery.version) ||
        !hex(delivery.implementation) ||
        (delivery.version === 1 && (!record(delivery.contexts) || !record(delivery.trees))) ||
        (delivery.version === 2 &&
          (delivery.format !== "airi-navigation-record/1" || !record(delivery.roots)))
      )
        throw Error("unknown navigation delivery checkpoint");
      // The private membership tree is not a publication output. Its nodes
      // remain required to update a small semantic frontier on the next edit.
      const inventory = navigationInventoryTree(retainedStore);
      const walk = async (descriptor, layout = descriptor?.layout) => {
        if (!descriptor) return;
        const node = await inventory.inspect({ ...descriptor, layout });
        if (node.kind === "branch") for (const child of node.children) await walk(child, layout);
        else for (const row of node.rows) if (row.inline === undefined) await get(row.value);
      };
      await walk(delivery.inventory?.tree);
      await walk(delivery.checkpoint?.ownership?.tree);
      if (delivery.version === 1) {
        for (const checkpoint of new Set([delivery.checkpoint, ...Object.values(delivery.trees)]))
          if (checkpoint) await map(checkpoint.outputs);
        for (const context of Object.values(delivery.contexts)) await mark(context.ref.hash);
      } else {
        const catalog = navigationRecordCatalogTree(retainedStore);
        const checkpoints =
          delivery.checkpoint?.version === 2
            ? Object.values(delivery.checkpoint.groups).map((group) => group.checkpoint)
            : [delivery.checkpoint];
        for (const checkpoint of checkpoints) {
          const root = checkpoint?.catalog,
            todo = root ? [root] : [];
          while (todo.length) {
            const descriptor = todo.pop(),
              node = await catalog.inspect({ ...descriptor, layout: root.layout });
            if (node.kind === "branch") todo.push(...node.children);
            else for (const row of node.rows) if (row.inline === undefined) await get(row.value);
          }
        }
        await map(delivery.checkpoint.outputs);
      }
    }
    // Optional packing roots remain private and disposable. Public ownership
    // is still the ordinary exact output manifest; raw fragments can be
    // recovered from these complete, authenticated containers after eviction.
    for (const product of [
      ...Object.values(state.minimap ?? {}).map((row) => row.product),
      ...Object.values(state.minimapFragmentPreviousProducts ?? {}).map((row) =>
        row?.version === 1 ? row.product : null,
      ),
    ]) {
      if (product?.completedStages)
        await once("completed-native-stages", product.completedStages, () =>
          retainCompletedNativeStages(product.completedStages, { get, mark, nodes: completedNodes }),
        );
      if (!hex(product?.fragmentPackState)) continue;
      const packing = await readMinimapFragmentPackState(store, product);
      if (!packing) continue;
      objects.add(product.fragmentPackState);
      for (const name of ["append", "prepend"])
        if (hex(product[name]) && (await store.has(product[name]))) objects.add(product[name]);
      for (const pack of packing.packs) if (await store.has(pack.hash)) objects.add(pack.hash);
    }
    // Program nodes are disposable, but accepted native producers own their
    // executable CAS bytes. Cache metadata cannot create publication authority.
    for (const value of Object.values(state.minimap ?? {})) {
      const refs = value.producer?.programReferences;
      if (refs !== undefined) {
        if (!validNativeProgramReferences(refs)) throw Error("unknown native program references");
        for (const family of Object.values(refs.families))
          for (const hash of Object.values(family.programs)) await mark(hash);
      }
    }
    for (const ref of Object.values(state.developmentDocuments ?? {})) await capsule(ref);
    if (state.developmentInputs) await get(state.developmentInputs);
    if (state.developmentSearch) {
      const root = await json(state.developmentSearch);
      if (root.version !== 1 || !record(root.collections) || typeof root.indexFile !== "string")
        throw Error("unknown development search root");
      for (const hash of Object.values(root.collections)) await collection(await json(hash), stateFile);
    }
    const journal = await file(stateFile + ".journal");
    if (journal) {
      if (journal.rollbackStore === undefined) {
        for (const hash of Object.values(journal.before ?? {})) if (hash !== null) await get(hash);
      } else if (journal.rollbackStore !== 1) throw Error("unknown rollback store");
    }
  }
  // Existing successful publication truth also owns its CAS map leaves and
  // append-only progress heads. Unknown schemas stop collection conservatively.
  const publicationJson = async (ref) => {
    checkpoint?.();
    if (
      !record(ref) ||
      !hex(ref.hash) ||
      typeof ref.root !== "string" ||
      (await realpath(ref.root)) !== ref.root ||
      path.basename(path.dirname(ref.root)) !== "compiler"
    )
      throw Error("invalid publication CAS reference");
    if (ref.root === shared) return json(ref.hash);
    const bytes = await new ContentStore(ref.root).get(ref.hash);
    if (!bytes) throw Error("missing publication CAS reference");
    return JSON.parse(bytes);
  };
  const publicationTarget = async (value, root) => {
    if (value.kind !== "publication-target") return value;
    const ref = value.body;
    if (
      value.version !== 1 ||
      value.sourceSchema !== 3 ||
      Object.keys(value).some(
        (key) => !["kind", "version", "sourceSchema", "body", "inflight"].includes(key),
      ) ||
      !record(ref) ||
      ref.kind !== "publication-target-body" ||
      ref.version !== 1 ||
      Object.keys(ref).sort().join(",") !== "hash,kind,root,version" ||
      (root !== undefined && ref.root !== root)
    )
      throw Error("unknown publication target wrapper");
    const body = await publicationJson(ref);
    if (
      !record(body) ||
      body.kind !== "publication-target-body" ||
      body.version !== 1 ||
      Object.keys(body).sort().join(",") !== "kind,target,version" ||
      !record(body.target) ||
      !record(body.target.scopes) ||
      body.target.kind === "publication-target" ||
      Object.hasOwn(body.target, "inflight")
    )
      throw Error("unknown publication target body");
    const references = (value) => {
      if (record(value)) {
        if (Object.hasOwn(value, "at") && Object.hasOwn(value, "identity") && Object.hasOwn(value, "source"))
          return;
        if (typeof value.root === "string" && path.isAbsolute(value.root) && Object.hasOwn(value, "hash")) {
          if (value.root !== ref.root || !hex(value.hash))
            throw Error("publication target reference escapes its persistent CAS");
          return;
        }
        for (const item of Object.values(value)) references(item);
      } else if (Array.isArray(value)) for (const item of value) references(item);
    };
    references(body);
    if (Object.hasOwn(value, "inflight")) references(value.inflight);
    return { ...body.target, ...(Object.hasOwn(value, "inflight") ? { inflight: value.inflight } : {}) };
  };
  const publicationMap = async (value) => {
    if (!record(value)) throw Error("invalid publication map");
    if (value.kind !== "publication-map") return value;
    const height = value.height ?? 1;
    if (
      ![1, 2].includes(value.version) ||
      !Number.isSafeInteger(value.count) ||
      value.count < 0 ||
      !Number.isInteger(height) ||
      height < 1 ||
      height > 32
    )
      throw Error("unknown publication map schema");
    const index = await publicationJson(value);
    if (
      index.kind !== "publication-map-parts" ||
      index.version !== value.version ||
      !Array.isArray(index.parts) ||
      (value.version === 2 && (index.height !== height || index.parts.length > 64))
    )
      throw Error("unknown publication map parts");
    if (
      index.parts.some(
        (part) =>
          !record(part) ||
          !hex(part.hash) ||
          !Number.isSafeInteger(part.count) ||
          part.count <= 0 ||
          typeof part.first !== "string" ||
          typeof part.last !== "string" ||
          Buffer.compare(Buffer.from(part.first), Buffer.from(part.last)) > 0,
      ) ||
      index.parts.reduce((sum, part) => sum + part.count, 0) !== value.count
    )
      throw Error("invalid publication map ranges");
    const result = {};
    let last = null;
    for (const part of index.parts) {
      const leaf =
        value.version === 2 && height > 1
          ? await publicationMap({
              root: value.root,
              hash: part.hash,
              kind: "publication-map",
              version: 2,
              height: height - 1,
              count: part.count,
              first: part.first,
              last: part.last,
            })
          : await publicationJson({ root: value.root, hash: part.hash });
      if (!record(leaf)) throw Error("invalid publication map leaf");
      const keys = Object.keys(leaf).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      if (
        !record(leaf) ||
        keys.length !== part.count ||
        keys[0] !== part.first ||
        keys.at(-1) !== part.last ||
        (last !== null && Buffer.compare(Buffer.from(last), Buffer.from(part.first)) >= 0)
      )
        throw Error("invalid publication map ranges");
      Object.assign(result, leaf);
      last = part.last;
    }
    if (
      Object.keys(result).length !== value.count ||
      (value.first !== undefined && index.parts[0]?.first !== value.first) ||
      (value.last !== undefined && index.parts.at(-1)?.last !== value.last)
    )
      throw Error("invalid publication map count");
    return result;
  };
  for (const stamp of stamps)
    for (const namespace of Object.values(stamp.publish ?? {}))
      for (const encodedTarget of Object.values(namespace.objectsByTarget ?? {})) {
        const target = await publicationTarget(encodedTarget, stamp.artifactRoot);
        const identities = new Set(),
          sourceIdentities = new Set(),
          sources = [];
        const addSources = async (value) => {
          for (const [identity, source] of Object.entries(await publicationMap(value))) {
            sourceIdentities.add(identity);
            sources.push(source);
          }
        };
        await addSources(target.sources ?? {});
        if (target.sourceSchema !== undefined && target.sourceSchema !== 2)
          throw Error("unknown publication source schema");
        if (target.sourceSchema === 2)
          for (const scope of Object.values(target.scopes ?? {}))
            for (const field of ["sourcesCurrent", "sourcesPrevious"]) await addSources(scope[field] ?? {});
        for (const scope of Object.values(target.scopes ?? {}))
          for (const field of ["current", "previous"])
            for (const identity of Object.values(await publicationMap(scope[field] ?? {})))
              identities.add(identity);
        // Delivery and maintenance maps own their structural CAS leaves too.
        await publicationMap(target.delivered ?? {});
        await publicationMap(target.retirementOrder ?? {});
        if (record(target.pendingCleanup))
          for (const retired of Object.values(await publicationMap(target.pendingCleanup))) {
            const source = retired?.source;
            if (source?.root === shared) await mark(source.hash);
          }
        for (const scope of Object.values(target.scopes ?? {})) {
          await publicationMap(scope.identityCounts ?? {});
          await publicationMap(scope.previousRetirements ?? {});
          if (scope.ownership) {
            await publicationMap(scope.ownership.counts ?? {});
            for (const ref of Object.values(scope.ownership.parts ?? {})) await publicationJson(ref);
          }
        }
        const pending = target.inflight;
        if (pending?.version === 2) {
          let cursor = pending.head;
          const seen = new Set();
          while (cursor) {
            const key = cursor.root + "/" + cursor.hash;
            if (seen.has(key)) throw Error("cyclic publication journal");
            seen.add(key);
            const node = await publicationJson(cursor);
            if (node.kind !== "publication-batch" || node.version !== 1 || !record(node.completed))
              throw Error("unknown publication journal");
            await addSources(node.sources);
            await publicationMap(node.keys);
            for (const identity of Object.values(node.completed)) identities.add(identity);
            cursor = node.previous;
          }
        } else if (pending) {
          if (pending.version !== undefined) throw Error("unknown publication inflight schema");
          await addSources(pending.sources ?? {});
          for (const identity of Object.values(pending.completed ?? {})) identities.add(identity);
        }
        for (const identity of identities)
          if (!sourceIdentities.has(identity)) throw Error("publication source retention schema missing");
        for (const source of sources) {
          if (source === null) continue;
          if (!record(source) || !hex(source.hash) || typeof source.root !== "string")
            throw Error("invalid publication source pin");
          if (source.root === shared) await mark(source.hash);
        }
      }
  return {
    objects,
    looseObjects,
    preparedMetadata,
    unitPlanObjects,
    completedNodes,
    evidence,
    outputs: [...outputs],
    work,
  };
}
