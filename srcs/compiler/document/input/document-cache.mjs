import { neutralDocumentQuality } from "../../authoring/document-quality.mjs";
import { mapBoundedIO } from "../../execution/resources/bounded-io.mjs";
import { ioConcurrency } from "../../execution/execution-access.mjs";
import { isSemanticDocument, readSemanticBlock } from "../../semantic/blocks/semantic-block-ir.mjs";
import { semanticPayloads } from "../../semantic/article/semantic-contributions.mjs";
import {
  isContributionReference,
  persistContributions,
  readContributions,
} from "../../semantic/article/semantic-contribution-store.mjs";
import {
  isDocumentPlanReference,
  persistedDocumentPlan,
  readDocumentPlanReference,
  openDocumentPlanReference,
  documentPlanObjectLocator,
  unitPlanWork,
} from "../../article/units/persistent-unit-plan.mjs";
import { createStructuredProseReader } from "../domain/structured-prose-group.mjs";
import { canonical, digest } from "../../storage/content-identity.mjs";
import { readStoredDocumentResult } from "../../article/catalog/stored-document-result.mjs";
import { validCommentGate } from "../../authoring/comments/comment-gate-contract.mjs";
import {
  createBodyTree,
  isBodyTreeReference,
  materializeBodyTree,
  replaceBodyTreeSameLength,
} from "../page/document-body-tree.mjs";

const validDocumentStorage = (value) =>
  value?.storageVersion === 4
    ? isContributionReference(value.semanticContributions) &&
      (value.documentPlanReference === undefined ||
        (isDocumentPlanReference(value.documentPlanReference) && value.documentPlan === undefined))
    : value?.storageVersion === 3
      ? isSemanticDocument(value.semanticDocument)
      : value?.storageVersion === 2 && isBodyTreeReference(value.body);

async function restoreDocumentReferences(
  store,
  value,
  { counters = {}, restorePlan, native, includePlan = false, signal } = {},
) {
  if (value.storageVersion !== 4) return value;
  const semanticDocument = native
    ? native.document
    : await readContributions(store, value.semanticContributions, counters, { signal });
  const { semanticContributions: _reference, documentPlanReference: planReference, ...rest } = value;
  const documentPlan =
    includePlan && planReference
      ? native
        ? native.plan
        : await restorePlan(planReference)
      : value.documentPlan;
  return {
    ...rest,
    storageVersion: 3,
    semanticDocument,
    ...(documentPlan ? { documentPlan } : {}),
    ...(!includePlan && planReference ? { documentPlanReference: planReference } : {}),
  };
}

/** Recover a committed compiler result by its CAS root, without rerunning the
 * frontend or opening raw block bodies. It remains a reference projection:
 * consumers authenticate their own envelopes/resources, not a success receipt. */
export async function readDocumentArtifact(
  store,
  body,
  { sourceDigest, commentReview = "strict", onWork, references = true, includePlan = false, signal } = {},
) {
  if (!/^[a-f0-9]{64}$/u.test(body ?? "") || !/^[a-f0-9]{64}$/u.test(sourceDigest ?? ""))
    throw Object.assign(Error("invalid baseline document identity"), { code: "DOCUMENT_BASELINE_INVALID" });
  signal?.throwIfAborted();
  const reader = signal
    ? {
        root: store.root,
        onPlanObject: store.onPlanObject,
        get: async (hash) => {
          signal.throwIfAborted();
          const bytes = await store.get(hash);
          signal.throwIfAborted();
          return bytes;
        },
      }
    : store;
  const raw = await reader.get(body);
  if (!raw)
    throw Object.assign(Error("baseline document artifact is missing"), {
      code: "DOCUMENT_BASELINE_UNAVAILABLE",
    });
  let value;
  try {
    value = JSON.parse(raw);
  } catch (cause) {
    throw Object.assign(Error("baseline document artifact encoding is invalid", { cause }), {
      code: "DOCUMENT_BASELINE_INVALID",
    });
  }
  if (
    !validDocumentStorage(value) ||
    value.metadata?.inputDigest !== sourceDigest ||
    !(
      neutralDocumentQuality(value.metadata, sourceDigest) ||
      validCommentGate(value.metadata?.commentGate, commentReview)
    )
  )
    throw Object.assign(Error("baseline document artifact does not match its captured input or proof"), {
      code: "DOCUMENT_BASELINE_INVALID",
    });
  if (!references) return value; // Root inspection is not a hydrated/proven document.
  const counters = {
    documentBaselineRootBytes: raw.length,
    documentContributionNodesRead: 0,
    documentContributionBytesRead: 0,
  };
  const planWork = unitPlanWork();
  try {
    return await restoreDocumentReferences(reader, value, {
      counters,
      includePlan,
      signal,
      restorePlan: (reference) => readDocumentPlanReference(reader, reference, { work: planWork, signal }),
    });
  } finally {
    onWork?.({ ...counters, ...planWork });
  }
}

/** The persisted document also carries its next incremental-edit baseline.
 * That baseline authenticates reuse of the planner, not rendered content. Keep
 * the original artifact/header as recovery locators, while native consumers
 * name the complete content and source positions independently of those hints. */
export async function documentContentIdentity(store, document, { signal } = {}) {
  signal?.throwIfAborted();
  if (document.semanticContributions?.objects) {
    const { objects: _locator, ...semanticContributions } = document.semanticContributions;
    document = { ...document, semanticContributions };
  }
  if (!document.documentPlanReference) return digest(canonical(document));
  const { header } = await openDocumentPlanReference(store, document.documentPlanReference, { signal }),
    { baseline: _baseline, ...content } = header;
  return digest(
    canonical({
      ...document,
      documentPlanReference: { ...document.documentPlanReference, header: content },
    }),
  );
}

// Set only by the proven same-length paragraph path after its baseline body
// has been normalized. It is deliberately non-serializable node metadata.
export const normalizedDocumentBody = Symbol("normalized-document-body");
export const normalizedDocumentBytes = Symbol("normalized-document-bytes");
export const documentBodyTreeEdit = Symbol("document-body-tree-edit");

/** Metadata-only consumers never open HTML or block bodies. Optional derived
 * analysis groups are restored before exposing a digest: rebuilding their
 * encoding can change that digest and hence the downstream page recipe. */
export async function cachedDocument(
  session,
  parameters,
  dependencies,
  compute,
  { validate = () => true, acceptedResult } = {},
) {
  let html;
  let retainedBytes;
  const counters = {
    documentPlanNodesRead: 0,
    documentPlanBytesRead: 0,
    documentPlanRecoveryNodesWritten: 0,
    documentContributionNodesRead: 0,
    documentContributionBytesRead: 0,
    documentContributionNodesWritten: 0,
    documentContributionBytesWritten: 0,
    documentContributionNodesReused: 0,
    documentBodyReads: 0,
    documentSemanticBodyReads: 0,
    documentBodyBytes: 0,
    documentBodyRepairs: 0,
    documentBodyNormalizeMs: 0,
    documentBodyStoreMs: 0,
    documentBodyTreePatches: 0,
    documentBodyTreeFallbacks: 0,
    documentBodyTreeBuilds: 0,
    documentNodeOtherMs: 0,
    documentProseGroupReads: 0,
    documentProseGroupBytes: 0,
    documentProseReadDecodeMs: 0,
  };
  const valid = (value) => validate(value) && validDocumentStorage(value);
  let repairingProse = false;
  let repairingContributions = false;
  const hydrated = new WeakMap();
  const planWork = unitPlanWork();
  const restorePlan = async (reference) => {
    try {
      return await readDocumentPlanReference(session.store, reference, { work: planWork });
    } finally {
      counters.documentPlanNodesRead = planWork.unitPlanNodesRead;
      counters.documentPlanBytesRead = planWork.unitPlanBytesRead;
    }
  };
  let produced = null;
  const hydrate = async (value) => {
    if (value.storageVersion !== 4) return value;
    if (hydrated.has(value)) return hydrated.get(value);
    const current =
      produced &&
      canonical(produced.reference) === canonical(value.semanticContributions) &&
      canonical(produced.planReference ?? null) === canonical(value.documentPlanReference ?? null);
    const result = await restoreDocumentReferences(session.store, value, {
      counters,
      restorePlan,
      native: current ? produced : null,
    });
    hydrated.set(value, result);
    return result;
  };
  const prose = createStructuredProseReader(session.store);
  const checkProseClosure = async (value) => {
    if (value.storageVersion !== 3) return;
    const groups = new Map();
    for (const part of semanticPayloads(value.semanticDocument)) {
      if (part.kind !== "literal" || !Object.hasOwn(part, "preparedWeb")) continue;
      const key = part.preparedWeb.group;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(part);
    }
    try {
      // Validate every occurrence, but a broken shared encoding is attempted
      // only once in this closure check instead of once per literal batch.
      await mapBoundedIO([...groups.values()], ioConcurrency(groups.size), async (parts) => {
        for (const part of parts) await prose.verify(part);
      });
    } finally {
      counters.documentProseGroupReads = prose.work.semanticProseGroupReads;
      counters.documentProseGroupBytes = prose.work.semanticProseGroupBytes;
      counters.documentProseReadDecodeMs = prose.work.semanticProseReadDecodeMs;
    }
  };
  const canRestoreProse = async (value) => {
    try {
      await checkProseClosure(await hydrate(value));
      return true;
    } catch (error) {
      if (["SEMANTIC_CONTRIBUTION_INVALID", "UNIT_PLAN_INVALID"].includes(error.code)) {
        repairingContributions = true;
        return false;
      }
      if (error.code === "PREPARED_WEB_UNIT_INVALID") return false;
      throw error;
    }
  };
  const persist = async ({
    allowStoredReferences = !repairingContributions && !repairingProse,
    repairValue,
  } = {}) => {
    const document = await compute({ allowStoredReferences });
    if (document.draftDocument)
      throw Object.assign(Error("pending document cannot enter the complete document cache"), {
        code: "DEVELOPMENT_DELIVERY_INCOMPLETE",
      });
    if (!validate(document)) throw Error("document validation evidence is missing or stale");
    const prepared = readStoredDocumentResult(document);
    if (prepared) {
      if (!validDocumentStorage(prepared)) throw Error("invalid stored document result");
      // No wire flag can enter here. The ordinary consumer still authenticates
      // the complete contribution/prose/resource closure and repairs through a
      // FULL producer on failure; no native product is restored by this handoff.
      return prepared;
    }
    if (document.semanticDocument) {
      if (!isSemanticDocument(document.semanticDocument)) throw Error("invalid document block IR");
      const value = { ...document, storageVersion: 3 };
      // New outputs cannot publish a successful receipt with dangling evidence.
      await checkProseClosure(value);
      if (repairingProse) {
        counters.documentBodyRepairs++;
        repairingProse = false;
      }
      const contributionStarted = performance.now();
      const reference = await persistContributions(session.store, document.semanticDocument, counters, {
        force: repairingContributions,
        // Restoring an existing receipt must recreate its exact locator. New
        // contributions share their document plan's transactional object store.
        objects: repairValue
          ? repairValue.semanticContributions?.objects
          : documentPlanObjectLocator(session.store, document.documentPlan),
      });
      counters.documentContributionPersistMs = performance.now() - contributionStarted;
      const planReference =
        reference &&
        (await persistedDocumentPlan(session.store, document.documentPlan, {
          force: repairingContributions,
          work: planWork,
        }));
      counters.documentPlanRecoveryNodesWritten = planWork.unitPlanNodesWritten;
      repairingContributions = false;
      if (reference) {
        produced = {
          reference,
          document: document.semanticDocument,
          planReference,
          plan: document.documentPlan,
        };
        const { semanticDocument: _semantic, documentPlan, ...rest } = document;
        return {
          ...rest,
          storageVersion: 4,
          semanticContributions: reference,
          ...(planReference
            ? { documentPlanReference: planReference }
            : documentPlan
              ? { documentPlan }
              : {}),
        };
      }
      return value;
    }
    const { html: body, ...metadata } = document;
    if (typeof body !== "string") throw Error("document compiler did not produce HTML");
    // HTML leaves this stage as UTF-8 (as it already did via writeFile in the
    // page pipeline). Normalize even ill-formed surrogate input consistently
    // on cold and warm paths, not only after reading a cached body.
    const normalizeStarted = performance.now();
    const proven = document[normalizedDocumentBody] === true;
    const supplied = proven ? document[normalizedDocumentBytes] : null;
    const bytes = Buffer.isBuffer(supplied) ? supplied : Buffer.from(body, "utf8");
    retainedBytes = bytes;
    html = proven ? body : bytes.toString("utf8");
    counters.documentBodyNormalizeMs += performance.now() - normalizeStarted;
    const storeStarted = performance.now();
    const edit = document[documentBodyTreeEdit];
    let reference;
    if (edit && isBodyTreeReference(edit.base)) {
      try {
        reference = await replaceBodyTreeSameLength(session.store, edit.base, edit);
        counters.documentBodyTreePatches++;
      } catch (error) {
        if (error.code || !/document body/.test(error.message)) throw error;
        counters.documentBodyTreeFallbacks++;
      }
    }
    if (!reference) {
      reference = await createBodyTree(session.store, bytes);
      counters.documentBodyTreeBuilds++;
    }
    counters.documentBodyStoreMs += performance.now() - storeStarted;
    return { ...metadata, storageVersion: 2, body: reference };
  };
  const metadataStarted = performance.now();
  const stored = await session.node("document", 4, parameters, dependencies, persist, {
    verify: valid,
    restore: async (value) => {
      // A page-template hit consumes the persisted metadata and final payloads,
      // not the raw contribution graph. Restore only at the consumer boundary.
      if (value.storageVersion === 4) return true;
      if (await canRestoreProse(value)) return true;
      // Recompute before exposing a digest to downstream page recipes. A new
      // V8 encoding can legitimately change the group and document identities.
      repairingProse = true;
      return false;
    },
  });
  const compiled = { ...stored };
  // Keep the completed result already owned by this page when the exact model
  // producer inputs still match. Private incremental-plan locators may differ
  // between equivalent memo results; browser/CSS rebinding must not turn that
  // into another source export and physical delivery preparation.
  if (!session.force && acceptedResult?.key === compiled.key && acceptedResult.digest !== compiled.digest) {
    const bytes = await session.store.get(acceptedResult.digest);
    if (bytes) {
      const value = JSON.parse(bytes);
      if (valid(value)) {
        compiled.digest = acceptedResult.digest;
        compiled.value = value;
        html = retainedBytes = undefined;
      }
    }
  }
  const references = async () => {
    try {
      const value = await hydrate(compiled.value);
      await checkProseClosure(value);
      return value;
    } catch (error) {
      if (
        !["SEMANTIC_CONTRIBUTION_INVALID", "UNIT_PLAN_INVALID", "PREPARED_WEB_UNIT_INVALID"].includes(
          error.code,
        )
      )
        throw error;
      repairingContributions = true;
      repairingProse = true;
      const repaired = await persist({ allowStoredReferences: false, repairValue: compiled.value });
      if (digest(canonical(repaired)) !== compiled.digest)
        throw Error("recovered document references do not match cached identity", { cause: error });
      hydrated.delete(compiled.value);
      return hydrate(repaired);
    }
  };
  let loadedPlan;
  const readPlan = () =>
    (loadedPlan ??= (async () => {
      if (!compiled.value.documentPlanReference) return compiled.value.documentPlan;
      try {
        return await restorePlan(compiled.value.documentPlanReference);
      } catch (error) {
        if (error.code !== "UNIT_PLAN_INVALID") throw error;
        repairingContributions = true;
        const repaired = await persist({ allowStoredReferences: false, repairValue: compiled.value });
        if (digest(canonical(repaired)) !== compiled.digest)
          throw Error("recovered document plan does not match cached identity", { cause: error });
        return restorePlan(repaired.documentPlanReference);
      }
    })());
  counters.documentNodeOtherMs =
    performance.now() - metadataStarted - counters.documentBodyNormalizeMs - counters.documentBodyStoreMs;
  let inflight;
  const materialize = () =>
    (inflight ??= (async () => {
      if ([3, 4].includes(compiled.value.storageVersion)) {
        const value = await references();
        try {
          // Verify every block reference before trusting the node. This is
          // read+sha256 per block, the exact shape ioConcurrency is tuned for,
          // so it runs bounded-parallel instead of one round trip at a time.
          const blocks = value.semanticDocument.parts.filter((part) => part.kind === "block");
          await mapBoundedIO(blocks, ioConcurrency(blocks.length), (part) => {
            counters.documentSemanticBodyReads++;
            return readSemanticBlock(session.store, part);
          });
        } catch (error) {
          if (error.code !== "SEMANTIC_BLOCK_INVALID") throw error;
          const repaired = await persist({ allowStoredReferences: false, repairValue: compiled.value });
          if (digest(canonical(repaired)) !== compiled.digest)
            throw Error("recovered semantic IR does not match cached identity", { cause: error });
          const repairedBlocks = (await hydrate(repaired)).semanticDocument.parts.filter(
            (part) => part.kind === "block",
          );
          await mapBoundedIO(repairedBlocks, ioConcurrency(repairedBlocks.length), (part) =>
            readSemanticBlock(session.store, part),
          );
          counters.documentBodyRepairs++;
        }
        const { storageVersion: _storage, documentPlanReference: _reference, ...document } = value;
        const documentPlan = await readPlan();
        return { ...document, ...(documentPlan ? { documentPlan } : {}) };
      }
      if (html === undefined) {
        counters.documentBodyReads++;
        let bytes;
        try {
          bytes = await materializeBodyTree(session.store, compiled.value.body);
        } catch (error) {
          if (error.code || !/document body/.test(error.message)) throw error;
        }
        if (bytes) {
          counters.documentBodyBytes += bytes.length;
          retainedBytes = bytes;
          html = bytes.toString("utf8");
        } else {
          // The caller rechecks the same input snapshot. Repair must reproduce
          // the entire IR digest, not just some plausible replacement HTML.
          const repaired = await persist({ allowStoredReferences: false });
          if (digest(canonical(repaired)) !== compiled.digest) {
            html = undefined;
            throw Error("recovered document IR does not match its cached metadata");
          }
          counters.documentBodyRepairs++;
        }
      }
      const { body: _body, storageVersion: _storage, ...metadata } = compiled.value;
      return { ...metadata, html };
    })());
  // Reference consumers authenticate their own prepared envelopes and emitted
  // resource closure. Do not first reopen every raw HTML body merely to pass
  // these immutable references to another consumer. This is not a successful
  // delivery receipt; legacy full-body consumers retain materialize().
  const consumeReferences = async () => {
    if (![3, 4].includes(compiled.value.storageVersion)) return materialize();
    const { storageVersion: _storage, ...document } = await references();
    return document;
  };
  return {
    ...compiled,
    materialize,
    consumeReferences,
    readPlan,
    retainedBytes: () => retainedBytes,
    bodyCounters: counters,
  };
}
