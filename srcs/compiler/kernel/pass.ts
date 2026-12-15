import { captureCanonical, canonical } from "./value.ts";
import { isCanonicalQueryResult } from "./query-value.ts";

export interface PassScope {
  readonly kind: "unit" | "document" | "collection";
  readonly id: string;
}
/** A local validation result, never a serialized cache certificate. */
export interface PassInput<T = unknown> {
  readonly value: T;
  readonly scope: PassScope;
  readonly version: string;
  readonly facts: readonly string[];
}
const inputs = new WeakSet<object>();
const scopeValid = (scope: PassScope) =>
  scope &&
  ["unit", "document", "collection"].includes(scope.kind) &&
  typeof scope.id === "string" &&
  scope.id.length > 0;

function ownPassInput<T>(
  value: T,
  scope: PassScope,
  version: string,
  facts: readonly string[],
): PassInput<T> {
  if (
    !scopeValid(scope) ||
    typeof version !== "string" ||
    !version ||
    facts.some((fact) => typeof fact !== "string" || !fact)
  )
    throw Object.assign(Error("invalid pass input identity"), { code: "PASS_IDENTITY_INVALID" });
  const result = Object.freeze({
    value: isCanonicalQueryResult(value) ? value : (captureCanonical(value) as T),
    scope: Object.freeze({ kind: scope.kind, id: scope.id }),
    version,
    facts: Object.freeze([...new Set(facts)]),
  });
  inputs.add(result);
  return result;
}

/** Establish facts by checks on an owned immutable input, not by caller labels.
 * Digest identity is supplied by the existing frozen-input/Query boundary. */
export function establishPassInput<T>(
  value: T,
  scope: PassScope,
  version: string,
  checks: Readonly<Record<string, (value: T) => boolean>>,
): PassInput<T> {
  const captured = ownPassInput(value, scope, version, Object.keys(checks));
  for (const [fact, check] of Object.entries(checks))
    if (typeof check !== "function" || !check(captured.value))
      throw Object.assign(Error("pass input does not establish " + fact), { code: "PASS_INVARIANT_INVALID" });
  return captured;
}

export interface CompilerPass<I, O> {
  readonly name: string;
  readonly scope: PassScope["kind"];
  readonly requires: readonly string[];
  readonly ensures: readonly string[];
  readonly changes: readonly string[];
  accepts(input: unknown): input is I;
  verifies(output: unknown): output is O;
  run(input: I): O | Promise<O>;
}
export interface PassEvent {
  readonly name: string;
  readonly stage: "before" | "after" | "failed";
  readonly elapsedMs: number | null;
  readonly value: unknown;
  readonly scope?: PassScope;
  readonly inputVersion?: string;
  readonly outputVersion?: string;
}

/** Execution policy is supplied outside passes; no hardware-selected semantics.
 * Facts are representation invariants, NOT Query analysis-preservation proofs.
 * Query reuse continues to verify actual dependency and result digests. */
export async function runPass<I, O>(
  pass: CompilerPass<I, O>,
  input: unknown,
  options: {
    /** Compatibility for older callers; production supplies a checked input. */
    facts?: ReadonlySet<string>;
    inputState?: PassInput<I>;
    scope?: PassScope;
    inputVersion?: string;
    outputVersion?: (value: O) => string;
    signal?: AbortSignal;
    now?: () => number;
    observe?: (event: PassEvent) => void;
  },
): Promise<{
  value: O;
  facts: ReadonlySet<string>;
  outputState?: PassInput<O>;
  changedScopes?: readonly string[];
}> {
  options.signal?.throwIfAborted();
  const state = options.inputState;
  if (
    state &&
    (!inputs.has(state) ||
      state.value !== input ||
      !scopeValid(options.scope!) ||
      state.scope.kind !== pass.scope ||
      state.scope.kind !== options.scope!.kind ||
      state.scope.id !== options.scope!.id ||
      state.version !== options.inputVersion ||
      options.facts !== undefined ||
      typeof options.outputVersion !== "function")
  )
    throw Object.assign(Error(pass.name + ": foreign, stale or unverified pass input"), {
      code: "PASS_INPUT_STALE",
    });
  if (!state && (options.scope || options.inputVersion || options.outputVersion))
    throw Object.assign(Error(pass.name + ": scoped pass requires verified input"), {
      code: "PASS_INPUT_MISSING",
    });
  if (!pass.accepts(input))
    throw Object.assign(Error(pass.name + ": invalid input representation"), { code: "PASS_INPUT_INVALID" });
  const priorFacts = new Set(state?.facts ?? options.facts ?? []);
  for (const fact of pass.requires)
    if (!priorFacts.has(fact))
      throw Object.assign(Error(pass.name + ": missing invariant " + fact), {
        code: "PASS_INVARIANT_MISSING",
      });
  const started = options.now?.();
  let outputVersion: string | undefined;
  const emit = (stage: PassEvent["stage"], value: unknown) =>
    options.observe?.({
      name: pass.name,
      stage,
      value,
      elapsedMs: started === undefined ? null : options.now!() - started,
      ...(state
        ? {
            scope: state.scope,
            inputVersion: state.version,
            ...(outputVersion === undefined ? {} : { outputVersion }),
          }
        : {}),
    });
  emit("before", input);
  try {
    const value = await pass.run(input);
    options.signal?.throwIfAborted();
    if (!pass.verifies(value))
      throw Object.assign(Error(pass.name + ": invalid output representation"), {
        code: "PASS_OUTPUT_INVALID",
      });
    outputVersion = state ? options.outputVersion!(value) : undefined;
    if (
      state &&
      outputVersion === state.version &&
      !Object.is(value, input) &&
      canonical(value) !== canonical(input)
    )
      throw Object.assign(Error(pass.name + ": changed output reused its input identity"), {
        code: "PASS_RESULT_IDENTITY",
      });
    // A changed representation does not inherit facts solely because their
    // names were omitted from "changes". Unchanged identity may retain them.
    const unchanged = state && Object.is(value, input) && outputVersion === state.version;
    const facts = new Set(state && !unchanged ? [] : priorFacts);
    for (const fact of pass.changes) facts.delete(fact);
    for (const fact of pass.ensures) facts.add(fact);
    const outputState = state ? ownPassInput(value, state.scope, outputVersion!, [...facts]) : undefined;
    const result = outputState?.value ?? value;
    options.signal?.throwIfAborted();
    emit("after", result);
    return {
      value: result,
      facts,
      ...(outputState
        ? {
            outputState,
            changedScopes: Object.freeze(outputVersion === state!.version ? [] : [state!.scope.id]),
          }
        : {}),
    };
  } catch (error) {
    if (state && error instanceof Error) {
      const structured = error as Error & { diagnostic?: Record<string, unknown> };
      structured.diagnostic = {
        ...structured.diagnostic,
        pass: pass.name,
        scope: state.scope,
        inputVersion: state.version,
      };
    }
    emit("failed", error);
    throw error;
  }
}
