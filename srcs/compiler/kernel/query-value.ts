import { canonical } from "./value.ts";

const captured = new WeakSet<object>();
const useCanonicalCapture = Symbol("use canonical query capture");

/** Copy ordinary data properties in canonical key order. Read descriptors so
 * the fast path never evaluates accessors. Copy shared branches per occurrence,
 * as JSON does, and freeze only containers allocated by this capture. */
function copyQueryValue(input: unknown, active: Set<object>): unknown {
  if (input === null || typeof input === "string" || typeof input === "boolean") return input;
  if (typeof input === "number" && Number.isFinite(input)) return input === 0 ? 0 : input;
  if (typeof input !== "object" || active.has(input)) throw useCanonicalCapture;
  active.add(input);
  try {
    const prototype = Object.getPrototypeOf(input);
    const keys = Reflect.ownKeys(input);
    const read = (key: string) => {
      const property = Object.getOwnPropertyDescriptor(input, key);
      if (!property?.enumerable || !Object.hasOwn(property, "value")) throw useCanonicalCapture;
      return copyQueryValue(property.value, active);
    };
    if (Array.isArray(input)) {
      const length = input.length;
      if (prototype !== Array.prototype || keys.length !== length + 1) throw useCanonicalCapture;
      const result = [];
      for (let index = 0; index < length; index++) result.push(read(String(index)));
      return Object.freeze(result);
    }
    if (prototype !== Object.prototype && prototype !== null) throw useCanonicalCapture;
    // Parsed query nodes frequently arrive in canonical order. Keep the
    // descriptor checks, without building a second array of key/value pairs.
    let ordered = true;
    let previous = "";
    for (const key of keys) {
      if (typeof key !== "string") throw useCanonicalCapture;
      if (previous > key) ordered = false;
      previous = key;
    }
    if (!ordered) keys.sort();
    const result: Record<string, unknown> = {};
    for (const key of keys as string[]) {
      const value = read(key);
      // Create a data property even for __proto__ and inherited setters.
      if (key in result) Object.defineProperty(result, key, { value, enumerable: true });
      else result[key] = value;
    }
    return Object.freeze(result);
  } finally {
    active.delete(input);
  }
}

function captureWithCanonicalEncoder<T>(input: T): { bytes: string; value: T } {
  const bytes = canonical(input);
  const value = JSON.parse(bytes) as T;
  const pending: unknown[] = [value];
  while (pending.length) {
    const item = pending.pop();
    if (item === null || typeof item !== "object") continue;
    for (const child of Object.values(item)) {
      if (child !== null && typeof child === "object") pending.push(child);
    }
    Object.freeze(item);
  }
  return { bytes, value };
}

export function captureCanonicalQueryResult<T>(input: T): { bytes: string; value: T } {
  let result: { bytes: string; value: T };
  try {
    if (Object.hasOwn(Object.prototype, "toJSON") || Object.hasOwn(Array.prototype, "toJSON"))
      throw useCanonicalCapture;
    const value = copyQueryValue(input, new Set()) as T;
    result = { bytes: JSON.stringify(value), value };
  } catch (error) {
    // Deep inputs use the existing encoder and its original limit.
    if (error !== useCanonicalCapture && !(error instanceof RangeError)) throw error;
    result = captureWithCanonicalEncoder(input);
  }
  if (result.value !== null && typeof result.value === "object") captured.add(result.value);
  return result;
}

export function isCanonicalQueryResult(value: unknown): boolean {
  return value !== null && typeof value === "object" && captured.has(value);
}
