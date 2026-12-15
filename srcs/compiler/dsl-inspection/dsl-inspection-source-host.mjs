import { deserialize } from "node:v8";
import { placeDslSource } from "./inventory/dsl-source-placement.mjs";
import { DevelopmentDocuments } from "../development/development-documents.mjs";
import { documentTaskOptions } from "../document/document-task-options.mjs";
import { captureLogicalSourceProjection } from "../logical/source/logical-source-projection.mjs";

/** A normal retained build supplies source policy, frozen metadata, symbols,
 * navigation and recipe identities. The inspection consumer owns one source
 * at a time; it never invents a permissive task for an authored document. */
export function createDslInspectionSourceHost({
  cacheRoot,
  memoryBytes,
  resourcePlan,
  referenceForSource,
  onWork,
}) {
  const documents = new DevelopmentDocuments({ cacheRoot, memoryBytes, maxDocuments: 1 });
  const sourceReference = async (source, signal) => {
    signal?.throwIfAborted();
    const reference = await referenceForSource(source, signal);
    if (!reference || reference.sourceDigest !== source.digest)
      throw Error("DSL source needs its matching retained build input: " + source.identity);
    return reference;
  };
  return {
    async returnSourceForSource(source, signal) {
      const reference = await sourceReference(source, signal),
        header = deserialize(await documents.store.get(reference.body));
      if (!header.baseline?.document) throw Error("DSL 来源缺少已接受的原文：" + source.identity);
      return {
        document: header.baseline.document,
        page: reference.relative,
        collection: header.task.collection,
        id: header.task.id,
        commentReview: header.task.commentReview,
      };
    },
    async projectionForSource(source, signal) {
      const reference = await sourceReference(source, signal),
        header = deserialize(await documents.store.get(reference.body)),
        recipes = [
          "frontKey",
          "syntaxKey",
          "domainKey",
          "webKey",
          "codeKey",
          "regionKey",
          "preparedKey",
          "analysisKey",
        ].map((field) => header[field]);
      if (!header.baseline?.document) return null;
      // The normal page and inspection page share this admitted native source.
      // Browser assets and compilation capsules are not its content identity.
      return captureLogicalSourceProjection({
        store: documents.store,
        source: source.identity,
        digest: source.digest,
        document: header.baseline.document,
        syntax: header.baseline.syntax ?? null,
        recipes,
        analysisKey: header.analysisKey,
        commentReview: header.task.commentReview,
        nativeImplementation: header.nativeSourceKey,
        signal,
      });
    },
    async acceptedSourceFor({ source, pageRelative, signal }) {
      const reference = await sourceReference(source, signal);
      return documents.withAcceptedSource(reference, signal, (value) =>
        placeDslSource({ ...value, source, pageRelative, store: documents.store }),
      );
    },
    async optionsForSource({ source, raw, pageRelative, signal }) {
      const reference = await sourceReference(source, signal);
      return documents.withCompilation(reference, signal, ({ data, session, semanticKernel }) => ({
        ...documentTaskOptions(
          {
            ...data,
            task: { ...data.task, blockWorkers: 0, memoryBytes },
            resourcePlan,
          },
          { session, semanticKernel, source: raw, onWork },
        ),
        ...(pageRelative == null
          ? {}
          : { webLocation: { source: data.task.relative, target: pageRelative } }),
      }));
    },
    /** A composed page must publish the same source-navigation capabilities,
     * not only its article payloads. Consume these while this source is active;
     * the page's normal navigation producer owns merging and delivery. */
    async pageInputsForSource(source, signal) {
      const reference = await sourceReference(source, signal);
      const header = deserialize(await documents.store.get(reference.body)),
        data = deserialize(await documents.store.get(header.compilation));
      return {
        navigationRuntime: data.task.symbolRuntime,
        navigationStyles: data.task.symbolStyles,
        navigationRecords: data.task.symbolRecordRoots,
        navigationContexts: data.task.symbolPackContexts,
      };
    },
    close: () => documents.close(),
  };
}
