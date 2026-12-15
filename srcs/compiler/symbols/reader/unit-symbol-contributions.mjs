import { canonical } from "../../storage/content-identity.mjs";
import { immutable } from "../../kernel/value-runtime.mjs";

const empty = Object.freeze({ contexts: 0, hasOutputs: false, outputs: Object.freeze({}) });

/** Unit-owned navigation resources, separate from document citation facts.
 * Only accepted producer results enter this summary; no serialized certificate. */
export function captureUnitSymbols(entry, pendingContexts = 0) {
  const contexts = entry?.symbolContexts ?? pendingContexts;
  if (!Number.isSafeInteger(contexts) || contexts < 0) throw Error("invalid unit symbol count");
  const outputs = entry?.symbolOutputs ?? {};
  if (!contexts && !Object.keys(outputs).length) return empty;
  return Object.freeze({
    contexts,
    hasOutputs: Boolean(Object.keys(outputs).length),
    outputs: immutable({ ...outputs }),
  });
}
export function joinUnitSymbols(left, right) {
  if (left === empty) return right;
  if (right === empty) return left;
  return Object.freeze({
    contexts: left.contexts + right.contexts,
    hasOutputs: left.hasOutputs || right.hasOutputs,
    left,
    right,
  });
}
export const emptyUnitSymbols = empty;

function collectOutputs(summary, citations, onWork) {
  const outputs = { ...citations };
  const pending = [summary];
  let leaves = 0;
  while (pending.length) {
    const item = pending.pop();
    if (!item?.hasOutputs) continue;
    if (item.left) {
      pending.push(item.right, item.left);
      continue;
    }
    leaves++;
    for (const [name, hash] of Object.entries(item.outputs)) {
      if (Object.hasOwn(outputs, name) && outputs[name] !== hash)
        throw Error("conflicting unit symbol output: " + name);
      outputs[name] = hash;
    }
  }
  onWork?.({ frontendSymbolOutputLeaves: leaves });
  return Object.freeze(outputs);
}
/** Materialization belongs at the complete output boundary, not at every
 * unchanged record. Readers asking only for counts/citations never visit leaves. */
export function symbolsFromUnits(facts, summary, citations = {}, onWork) {
  if (!facts) return undefined;
  const { outputs: _outputs, contexts: _contexts, ...rest } = facts;
  let outputs;
  return Object.freeze({
    ...rest,
    contexts: summary.contexts,
    get outputs() {
      return (outputs ??= collectOutputs(summary, citations, onWork));
    },
  });
}
export function symbolsMatchUnits(symbols, summary, citations = {}) {
  return (
    symbols &&
    symbols.contexts === summary.contexts &&
    canonical(symbols.outputs) === canonical(collectOutputs(summary, citations))
  );
}
