/** Admit titles and Context coverage before source workers start. */
import path from "node:path";
import { mapPool, ioConcurrency } from "../../../scripts/config/hardware.mjs";
import {
  matchesSourceParagraphWitness,
  unchangedAuthoredCodeForParagraph,
} from "../../article/regions/authored-paragraph-reuse.mjs";
import { inspectDocumentTitle } from "./document-title-inspection.mjs";
import { runWorkerTask } from "../../execution/workers/run-worker-task.mjs";

const worker = new URL("./document-title-worker.mjs", import.meta.url);

// One build owns these reservations and buffers. Reserve before worker
// dispatch so concurrently completed documents cannot exceed the host cap.
export class AdmittedDocumentSyntax {
  #remaining;
  #pending = new Map();
  #closed = false;
  constructor(limit, implementation) {
    this.#remaining = limit;
    this.implementation = implementation;
  }
  async inspect(sourcePath, input, document, inspect) {
    const limit = Math.min(this.#remaining, input.size * 4);
    if (this.#closed || !limit || limit < input.size) return (await inspect()).title;
    this.#remaining -= limit;
    let retained = 0;
    try {
      const { title, syntax } = await inspect(limit, document);
      if (
        !this.#closed &&
        syntax?.buffer instanceof ArrayBuffer &&
        syntax.buffer.byteLength <= limit &&
        syntax.hash === input.hash &&
        syntax.bytes === input.size &&
        syntax.document === document
      ) {
        retained = syntax.buffer.byteLength;
        this.#pending.set(sourcePath, syntax);
      }
      return title;
    } finally {
      this.#remaining += limit - retained;
    }
  }
  // The author worker gets a structured clone. The original buffer is still
  // owned here for the renderer's single transfer, even on an audit failure.
  forAuthor(sourcePath, hash, bytes) {
    const value = this.#pending.get(sourcePath);
    return value && value.hash === hash && value.bytes === bytes ? value : null;
  }
  take(task, implementation) {
    if (!task) return null;
    const value = this.#pending.get(task.sourcePath);
    if (!value) return null;
    this.#pending.delete(task.sourcePath);
    this.#remaining += value.buffer.byteLength;
    return implementation === this.implementation &&
      value.document === task.documentPath &&
      value.hash === task.hash &&
      value.bytes === task.bytes
      ? { ...value, implementation }
      : null;
  }
  clear() {
    this.#closed = true;
    this.#pending.clear();
  }
}

export async function captureDocumentTitles(
  directory,
  names,
  {
    snapshot,
    algorithm,
    previous,
    pipeline = "document",
    allowMissingContext,
    requireSectionContext = true,
    budget,
    admittedSyntax,
    titleAdmission,
    paragraphBaseline,
    logicalDirectory,
    signal,
  } = {},
) {
  const captured = await snapshot.captureMany(names.map((name) => path.join(directory, name)));
  return mapPool(
    names,
    ioConcurrency(names.length),
    async (name, index) => {
      const input = captured[index],
        id = name.slice(0, -3),
        sourcePath = path.join(directory, name);
      const before = previous?.docs?.[id];
      const priorAdmission = before && previous.pipeline === pipeline && before.titleKey === algorithm;
      if (priorAdmission && before.sourceHash === input.hash)
        return { name, id, sourcePath, input, title: before.title };
      const details = {
        name,
        id,
        sourcePath,
        ordinary: pipeline === "document",
        allowMissingContext,
        requireSectionContext,
      };
      const syntaxMemory = Math.max(128 * 2 ** 20, 64 * input.size);
      const share =
        admittedSyntax && !before && input.size <= 20 * 2 ** 20 && syntaxMemory <= budget?.memoryBytes;
      const workerMemory = share ? syntaxMemory : Math.max(128 * 2 ** 20, 32 * input.size);
      const parallel = budget?.workers > 1 && workerMemory <= budget.memoryBytes;
      let paragraphTitleReused = false;
      const inspect = async () => {
        signal?.throwIfAborted();
        if (paragraphBaseline && priorAdmission && typeof before.title === "string") {
          const documentIdentity = path
            .relative(paragraphBaseline.root, sourcePath)
            .split(path.sep)
            .join("/");
          const syntaxDocument = path.posix.join(logicalDirectory, name);
          const { syntaxKey } = paragraphBaseline;
          const markdown = await snapshot.text(sourcePath);
          let witness;
          await unchangedAuthoredCodeForParagraph(
            markdown,
            { inputDigest: before.sourceHash, documentIdentity, syntaxDocument },
            { ...paragraphBaseline, signal, onSourceWitness: (value) => (witness = value) },
          );
          // A closed plain-prose change preserves title candidates, Context
          // fences and their adjacency. Bind that proof to the captured bytes.
          paragraphTitleReused = matchesSourceParagraphWitness(witness, {
            previousDigest: before.sourceHash,
            currentDigest: input.hash,
            documentIdentity,
            syntaxKey,
          });
          if (paragraphTitleReused) return before.title;
        }
        const { bytes } = await snapshot.capture(sourcePath, true);
        if (!parallel) return inspectDocumentTitle(bytes, details);
        const run = (limit, syntaxDocument) =>
          runWorkerTask(worker, { ...details, bytes, limit, syntaxDocument }, { signal });
        return share
          ? admittedSyntax.inspect(sourcePath, input, path.posix.join(logicalDirectory, name), run)
          : (await run()).title;
      };
      const produce = () => (parallel ? budget.run(workerMemory, inspect) : inspect());
      let title,
        sharedTitleAdmissionReused = false;
      if (titleAdmission && !priorAdmission) {
        // Persist only an exact successful inspection in the shared cache.
        // Paragraph handoffs already have their own output-owned proof.
        const memo = await titleAdmission.session.node(
          "document-title-admission",
          1,
          {
            document: path.posix.join(logicalDirectory, name),
            pipeline,
            allowMissingContext: allowMissingContext === true,
            requireSectionContext,
          },
          [titleAdmission.algorithm, input.hash],
          produce,
          {
            signal,
            verify: (value) => typeof value === "string",
            onCache: ({ status }) => (sharedTitleAdmissionReused = status === "reused"),
          },
        );
        title = memo.value;
      } else title = await produce();
      return { name, id, sourcePath, input, title, paragraphTitleReused, sharedTitleAdmissionReused };
    },
    { observation: { action: "核验标题与 Context 覆盖", unit: "文档", object: directory } },
  );
}
