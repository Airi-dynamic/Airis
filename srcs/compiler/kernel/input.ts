import { canonical, captureCanonical, isCertifiedImmutable } from "./value.ts";
import { isCanonicalQueryResult } from "./query-value.ts";

export interface InputValue {
  readonly present: boolean;
  readonly digest: string;
  readonly value: unknown;
}
export interface World {
  read(key: string): Promise<InputValue>;
}
/** Authenticated capture membership, distinct from watcher observations. */
export interface AcceptedInputDelta {
  readonly version: 1;
  readonly from: string | null;
  readonly to: string;
  readonly changes: readonly {
    readonly path: string;
    readonly event: "add" | "change" | "unlink";
    readonly before: readonly (string | number)[] | null;
    readonly after: readonly (string | number)[] | null;
  }[];
}

export function assertInputRecord(value: object): void {
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null)
    throw Error("compiler inputs must be plain records");
  if (
    Object.getOwnPropertySymbols(value).length ||
    Object.values(Object.getOwnPropertyDescriptors(value)).some((d) => d.get || d.set || !d.enumerable)
  )
    throw Error("compiler inputs cannot contain accessors, symbols or hidden properties");
}

const captured = new WeakSet<object>();

/** Own host values without freezing the provider. Only envelopes captured here
 * can skip copying when passed from FrozenEnvironment into QueryRun. */
export function captureInput(input: InputValue, key: string): InputValue {
  if (typeof key !== "string" || !key || !input || typeof input !== "object")
    throw Error("invalid frozen input: " + key);
  if (captured.has(input)) return input;
  assertInputRecord(input);
  if (
    typeof input.present !== "boolean" ||
    typeof input.digest !== "string" ||
    !input.digest ||
    (!input.present && input.value !== null)
  )
    throw Error("invalid frozen input: " + key);
  const { value, ...descriptor } = input;
  canonical(descriptor);
  // Preserve primitive source without a full JSON round trip.
  const owned =
    isCertifiedImmutable(value) ||
    isCanonicalQueryResult(value) ||
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
      ? value
      : captureCanonical(value);
  // owned is either a primitive or certified. Do not encode the envelope:
  // a document source can be tens of megabytes and already has value semantics.
  const result = Object.freeze({ present: input.present, digest: input.digest, value: owned });
  captured.add(result);
  return result;
}
