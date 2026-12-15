import { canonical, digest } from "../../storage/content-identity.mjs";
import { directQueryStore } from "../../storage/query/query-store.mjs";
import { consumeQueryFrontier } from "../../execution/graph/query-frontier.mjs";
import { domainExtensions } from "./domain-adapters.mjs";
import { recordDomainEvidence } from "./domain-evidence.mjs";
import { unitTicket } from "../../article/units/unit-reference.mjs";
import {
  createDocumentUnitExecution,
  documentUnitMembers,
  releaseDocumentUnitExecution,
} from "../../article/units/document-units.mjs";

const runtimeQueries = new WeakMap();
function queriesFor(runtime) {
  let queries = runtimeQueries.get(runtime);
  if (queries) return queries;
  const registry = new runtime.DomainRegistry(domainExtensions.values());
  queries = new Map(
    [...registry.entries()].map(([name, extension]) => [
      name,
      {
        name: "domain." + name,
        version: extension.version,
        async dependencies(context, identity) {
          const input = await context.input(identity);
          if (!input.present || !runtime.isDomainInput(input.value) || input.value.dialect !== name)
            throw Error("missing or incompatible frozen DSL input: " + identity);
          return input.value;
        },
        compute(input) {
          return extension.parse(input);
        },
        validate: extension.validate,
      },
    ]),
  );
  runtimeQueries.set(runtime, queries);
  return queries;
}

/** Source dependencies are captured before any lowering mutates Markdown nodes.
 * This run's world is immutable. Duplicate content shares a query, never an
 * occurrence, author range or navigation target. */
export async function prepareDomainModels(
  tree,
  file = {},
  options = {},
  buildError = (_node, _file, _lang, error) => error,
) {
  options.signal?.throwIfAborted();
  const pending = [];
  const inputs = new Map();
  const document = String(file.path ?? options.document ?? "<input>");
  const execution =
    options.unitExecution ?? createDocumentUnitExecution(tree, file, { ...options, onWork: undefined });
  try {
    for (const { node, dialect, occurrence, unit } of documentUnitMembers(execution, tree)) {
      if (node.type !== "code" || node.lang !== dialect)
        throw Error("domain member changed before preparation");
      if (unitTicket(node)?.inherited) continue;
      const input = {
        dialect,
        body: node.value,
        meta: (node.meta ?? "").trim(),
        review: node.data?.reviewContext ?? null,
        ...(node.data?.sourceBinding ? { sourceBinding: node.data.sourceBinding } : {}),
      };
      const content = digest(canonical(input)),
        key = "dsl:" + content;
      if (!inputs.has(key)) inputs.set(key, { present: true, digest: content, value: input });
      pending.push({ node, input, key, content, occurrence, unit });
    }
  } finally {
    if (!options.unitExecution) releaseDocumentUnitExecution(execution);
  }
  const counters = { domainUnits: pending.length, domainQueriesComputed: 0, domainQueriesReused: 0 };
  if (!pending.length) {
    const records = Object.freeze([]);
    options.onRecords?.(records);
    options.onWork?.(counters);
    return records;
  }
  // Repository workers receive the same TypeScript implementation transpiled
  // by the existing runtime kit. Direct source callers may use native stripping;
  // portable bundles inline this import. Neither path changes domain semantics.
  const runtime = options.runtime ?? (await import("../../kernel/index.ts")).semanticKernel;
  const { QueryRun, runPass, establishPassInput, isDomainInput, isDomainRecord, immutable } = runtime;
  const queries = queriesFor(runtime);
  const query = new QueryRun(
    {
      async read(key) {
        return inputs.get(key) ?? { present: false, digest: digest("missing:" + key), value: null };
      },
    },
    options.store ?? directQueryStore,
    {
      signal: options.signal,
      now: options.now,
      trace(event) {
        if (event.event === "computed") counters.domainQueriesComputed++;
        if (event.event === "reused") counters.domainQueriesReused++;
        options.onQuery?.(event);
      },
    },
  );
  const records = [];
  await consumeQueryFrontier(
    pending,
    ({ node, key, content, occurrence }) => {
      try {
        const scope = { kind: "unit", id: occurrence };
        const inputState = establishPassInput(inputs.get(key).value, scope, content, {
          syntax: isDomainInput,
        });
        inputs.set(key, { present: true, digest: content, value: inputState.value });
        return inputState;
      } catch (error) {
        throw buildError(node, file, node.lang, error);
      }
    },
    ({ input, key }) => query.getWithIdentity(queries.get(input.dialect), key),
    async ({ node, input, content, occurrence, unit }, inputState, read) => {
      try {
        const scope = { kind: "unit", id: occurrence };
        let modelDigest;
        const pass = {
          name: "resolve-domain:" + input.dialect,
          scope: "unit",
          requires: ["syntax"],
          ensures: ["domain.validated"],
          changes: [],
          accepts: isDomainInput,
          verifies: domainExtensions.get(input.dialect).validate,
          async run() {
            const result = await read();
            modelDigest = result.digest;
            return result.value;
          },
        };
        const { value: model, outputState } = await runPass(pass, inputState.value, {
          inputState,
          scope,
          inputVersion: content,
          outputVersion: () => modelDigest,
          signal: options.signal,
          observe: options.onPass,
          now: options.now,
        });
        const record = immutable({
          dialect: input.dialect,
          content,
          occurrence,
          origin: { document, range: node.position ? structuredClone(node.position) : null },
          model,
        });
        if (!isDomainRecord(record)) throw Error("invalid domain occurrence record");
        recordDomainEvidence(node, outputState);
        node.data = {
          ...node.data,
          domainModelDigest: modelDigest,
          domainModel: model,
          ...(unit ? { compilationUnit: unit.id } : {}),
        };
        records.push(record);
      } catch (error) {
        throw buildError(node, file, node.lang, error);
      }
    },
    { signal: options.signal },
  );
  options.signal?.throwIfAborted();
  options.onRecords?.(Object.freeze(records));
  options.onWork?.(counters);
  return records;
}

export { validateDomainSyntax } from "./domain-adapters.mjs";
