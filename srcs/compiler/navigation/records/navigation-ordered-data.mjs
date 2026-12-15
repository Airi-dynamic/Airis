import { canonical } from "../../storage/content-identity.mjs";

// Navigation records are plain, acyclic data. Walk them before stringify so
// the encoder can process large arrays of positions without a JS callback for
// every scalar. Keep already ordered branches, including parsed CAS records.
// A value with its own serialization semantics belongs to the general codec.
const needsReplacer = Symbol();
function orderedData(value) {
  if (!value || typeof value !== "object") return value;
  if (typeof value.toJSON === "function") throw needsReplacer;
  if (Array.isArray(value)) {
    let copy;
    for (let i = 0; i < value.length; i++) {
      const child = value[i],
        next = orderedData(child);
      if (child !== next) (copy ??= value.slice())[i] = next;
    }
    return copy ?? value;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw needsReplacer;
  const keys = Object.keys(value);
  let copy;
  for (let i = 1; i < keys.length; i++) {
    if (keys[i - 1] > keys[i]) {
      keys.sort();
      // Repeated position and reference shapes use the engine's fast
      // property layout. An own __proto__ must remain an ordinary key.
      copy = keys.includes("__proto__") ? Object.create(null) : {};
      break;
    }
  }
  for (const key of keys) {
    const child = value[key],
      next = orderedData(child);
    if (copy) copy[key] = next;
    else if (child !== next) (copy = { ...value })[key] = next;
  }
  return copy ?? value;
}

export function canonicalRecord(value) {
  try {
    return JSON.stringify(orderedData(value));
  } catch (error) {
    if (error !== needsReplacer) throw error;
    return canonical(value);
  }
}
