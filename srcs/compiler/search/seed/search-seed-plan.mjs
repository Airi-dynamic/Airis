import { nativeSearchProjectionPlan } from "../projection/search-projection-plan.mjs";

// Serialization belongs to the existing immutable contribution tree. Do not
// use indexIdentity here: compact index rows deliberately omit DOM locators,
// while a page seed must change when only an owner/path changes.
const encodings = new WeakMap();
const safeJson = (value) => JSON.stringify(value).replaceAll("<", "\\u003c");
const empty = Object.freeze({ bytes: 0, rows: 0, body: "" });

function encode(node, work) {
  if (!node) return empty;
  work.searchSeedPlanNodesVisited++;
  const hit = encodings.get(node);
  if (hit) {
    work.searchSeedPlanNodesReused++;
    return hit;
  }
  let encoded;
  if (node.left) {
    const left = encode(node.left, work),
      right = encode(node.right, work);
    encoded = {
      left,
      right,
      rows: left.rows + right.rows,
      bytes: left.bytes + right.bytes + Number(left.rows > 0 && right.rows > 0),
    };
  } else {
    const rows = node.value.projected;
    const body = safeJson(rows).slice(1, -1);
    work.searchSeedRowsSerialized += rows.length;
    encoded = { rows: rows.length, bytes: Buffer.byteLength(body), body };
  }
  Object.freeze(encoded);
  encodings.set(node, encoded);
  return encoded;
}

function collect(node, parts) {
  if (!node.rows) return;
  if (node.left) {
    collect(node.left, parts);
    collect(node.right, parts);
  } else parts.push(node.body);
}

/** Preserve the existing inline/frame wire bytes without flattening all rows
 * or serializing unchanged contributions again. The final contiguous seed is
 * still required by that wire format; account for it instead of hiding it. */
export function encodeSearchSeedPlan(projection, onWork) {
  const plan = nativeSearchProjectionPlan(projection);
  if (!plan) return null;
  const work = {
    searchSeedPlanNodesVisited: 0,
    searchSeedPlanNodesReused: 0,
    searchSeedRowsSerialized: 0,
    searchSeedJoinedBytes: 0,
  };
  const root = encode(plan.seedRoot ?? plan.root, work);
  const metadata = { v: 2, projection: projection.projection, sections: projection.sections };
  const prefix = safeJson(metadata).slice(0, -1) + ',"b":[';
  onWork?.(work);
  return { root, metadata, prefix, bytes: Buffer.byteLength(prefix) + root.bytes + 2 };
}
export function collectEncodedSearchRows(node, parts) {
  collect(node, parts);
}
export function serializeSearchSeed(projection, onWork) {
  const encoded = encodeSearchSeedPlan(projection, onWork);
  if (!encoded) {
    const payload = safeJson(projection);
    return { payload, bytes: Buffer.byteLength(payload) };
  }
  const parts = [];
  collect(encoded.root, parts);
  const payload = encoded.prefix + parts.join(",") + "]}";
  onWork?.({ searchSeedJoinedBytes: encoded.bytes });
  return { payload, bytes: encoded.bytes };
}
