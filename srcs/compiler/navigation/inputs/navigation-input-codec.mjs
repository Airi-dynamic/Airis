/** Pure normalized-input wire format. This dependency identity deliberately
 * excludes graph assembly, presentation, and storage/lease scheduling. */
import { canonical } from "../../storage/content-identity.mjs";
class ProofIntegrityError extends Error {
  constructor(message) {
    super(message);
    this.code = "PROOF_INTEGRITY";
  }
}
const manifestSchema = "NavigationInputManifest/1",
  treeSchema = "NavigationInputTree/1";
const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const names = ["files", "guides", "hovers", "occurrences", "symbols"];
const plain = (value) =>
  value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const count = (value) => Number.isSafeInteger(value) && value >= 0;
function ref(value) {
  if (!value || !sha(value.hash) || !count(value.bytes) || !value.bytes)
    throw new ProofIntegrityError("invalid navigation input reference");
  return value;
}

// Preserve distinctions that canonical JSON alone loses. In particular,
// own-property undefined can change legacy occurrence-derived relations.
export function encodeInputRecord(value) {
  // One shared path stack: copy it only for the rare corrected leaf instead
  // of allocating a path array for every visited value.
  const special = [],
    active = new Set(),
    at = [];
  let customJSON = false;
  const mark = (type) => special.push([[...at], type]);
  const visit = (item) => {
    if (item === undefined) {
      mark("undefined");
      return item;
    }
    if (typeof item === "number") {
      if (Number.isNaN(item)) mark("nan");
      else if (!Number.isFinite(item)) mark(item > 0 ? "infinity" : "negative-infinity");
      else if (Object.is(item, -0)) mark("negative-zero");
      return item;
    }
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (!Array.isArray(item) && !plain(item)) throw Error("navigation input must be plain data");
    if (active.has(item)) throw Error("cyclic navigation input");
    if (typeof item.toJSON === "function") customJSON = true;
    active.add(item);
    // Type corrections already require a complete visit in sorted key order.
    // Reuse it to order the wire value, copying only changed branches. This
    // leaves parsed, already ordered provider pages untouched.
    let ordered;
    if (Array.isArray(item)) {
      for (let i = 0; i < item.length; i++) {
        at.push(i);
        if (Object.hasOwn(item, i)) {
          const child = item[i],
            next = visit(child);
          if (child !== next) (ordered ??= item.slice())[i] = next;
        } else mark("hole");
        at.pop();
      }
    } else {
      const keys = Object.keys(item);
      for (let i = 1; i < keys.length; i++) {
        if (keys[i - 1] <= keys[i]) continue;
        keys.sort();
        ordered = keys.includes("__proto__") ? Object.create(null) : {};
        break;
      }
      for (const key of keys) {
        at.push(key);
        const child = item[key],
          next = visit(child);
        if (ordered) ordered[key] = next;
        else if (child !== next) (ordered = { ...item })[key] = next;
        at.pop();
      }
    }
    active.delete(item);
    return ordered ?? item;
  };
  const ordered = visit(value);
  return customJSON ? canonical({ value, special }) : JSON.stringify({ special, value: ordered });
}
export const inputLeafText = (section, rows) =>
  '{"schema":' +
  JSON.stringify(treeSchema) +
  ',"kind":"leaf","section":' +
  JSON.stringify(section) +
  ',"rows":[' +
  rows.join(",") +
  '],"records":' +
  rows.length +
  "}";
function restore(record) {
  if (!plain(record) || !Array.isArray(record.special))
    throw new ProofIntegrityError("invalid captured navigation record");
  let value = record.value;
  const values = {
    undefined: undefined,
    nan: NaN,
    infinity: Infinity,
    "negative-infinity": -Infinity,
    "negative-zero": -0,
  };
  const seen = new Set();
  for (const row of record.special) {
    if (
      !Array.isArray(row) ||
      row.length !== 2 ||
      !Array.isArray(row[0]) ||
      (!Object.hasOwn(values, row[1]) && row[1] !== "hole")
    )
      throw new ProofIntegrityError("invalid input type correction");
    const [parts, type] = row,
      key = canonical(parts);
    if (seen.has(key)) throw new ProofIntegrityError("duplicate input type correction");
    seen.add(key);
    if (!parts.length) {
      if (type === "hole") throw new ProofIntegrityError("root cannot be a hole");
      value = values[type];
      continue;
    }
    let parent = value;
    for (const part of parts.slice(0, -1)) {
      if (!parent || typeof parent !== "object" || !Object.hasOwn(parent, part))
        throw new ProofIntegrityError("missing input correction path");
      parent = parent[part];
    }
    const leaf = parts.at(-1);
    if (
      !parent ||
      typeof parent !== "object" ||
      (Array.isArray(parent) ? !count(leaf) || leaf >= parent.length : typeof leaf !== "string")
    )
      throw new ProofIntegrityError("invalid input correction target");
    if (type === "hole") {
      if (!Array.isArray(parent)) throw new ProofIntegrityError("non-array hole");
      delete parent[leaf];
    } else
      Object.defineProperty(parent, leaf, {
        value: values[type],
        writable: true,
        enumerable: true,
        configurable: true,
      });
  }
  return value;
}

function validManifest(value) {
  if (
    value?.schema !== manifestSchema ||
    !plain(value.sections) ||
    !["absent", "null", "array"].includes(value.hoverState) ||
    typeof value.scoped !== "boolean" ||
    !count(value.fileCount)
  )
    throw new ProofIntegrityError("invalid navigation input manifest");
  const expected = names.filter((name) => name !== "hovers" || value.hoverState === "array");
  if (canonical(Object.keys(value.sections).sort()) !== canonical(expected))
    throw new ProofIntegrityError("incomplete navigation input sections");
  for (const section of Object.values(value.sections)) {
    ref(section.tree);
    if (!count(section.records)) throw new ProofIntegrityError("invalid section count");
  }
  if (value.sections.files.records !== value.fileCount)
    throw new ProofIntegrityError("file count differs from capture");
  return value;
}

export { ref as inputRef, restore as restoreInputRecord, validManifest, treeSchema as INPUT_TREE_SCHEMA };
