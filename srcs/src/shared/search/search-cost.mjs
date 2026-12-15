/** Bounded count-min directory. Collisions only affect ordering, never recall. */
const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789_-";
const directorySize = alphabet.length ** 3 / 2;
function asciiSlot(gram) {
  if (gram.length !== 3) return -1;
  let slot = 0;
  for (let i = 0; i < 3; i++) {
    const digit = alphabet.indexOf(gram[i]);
    if (digit < 0) return -1;
    slot = slot * alphabet.length + digit;
  }
  return slot;
}

/** Only a zero slot rules a gram out. Keep that proof current when a posting
 * list changes without rebuilding the estimates for the entire vocabulary. */
export function updateGramCosts(costs, changes) {
  if (typeof costs?.asciiTriples !== "string") return;
  const triples = Uint8Array.from(atob(costs.asciiTriples), (c) => c.charCodeAt(0));
  if (triples.length !== directorySize) return;
  for (const [key, total] of changes) {
    if (!key.startsWith("g:")) continue;
    const slot = asciiSlot(key.slice(2));
    if (slot < 0) continue;
    const shift = (slot & 1) * 4;
    triples[slot >>> 1] =
      (triples[slot >>> 1] & ~(15 << shift)) | (Math.min(15, 32 - Math.clz32(total)) << shift);
  }
  costs.asciiTriples = btoa(String.fromCharCode(...triples));
  decoded.delete(costs);
}
// Each ASCII trigram owns four bits. Zero means absent from both visible
// and folded records. Nonzero counts are approximate and used only to order IO.
const decoded = new WeakMap();
export function gramCost(costs, gram, includeFolded) {
  // Older cost sketches were only hints. Reserve zero for a verified
  // absence in the new collision-free directory.
  const fallback = estimateCost(costs?.[includeFolded ? "all" : "visible"], "g:" + gram) || Infinity;
  const slot = asciiSlot(gram);
  if (slot < 0 || typeof costs?.asciiTriples !== "string") return fallback;
  let directory = decoded.get(costs);
  if (directory === undefined) {
    try {
      directory = atob(costs.asciiTriples);
    } catch {
      directory = "";
    }
    decoded.set(costs, directory);
  }
  if (directory.length !== directorySize) return fallback;
  const level = (directory.charCodeAt(slot >>> 1) >>> ((slot & 1) * 4)) & 15;
  return level ? Math.min(fallback, 2 ** (level - 1)) : 0;
}

export function costSlots(key, size) {
  let a = 2166136261,
    b = 5381;
  for (let i = 0; i < key.length; i++) {
    a = Math.imul(a ^ key.charCodeAt(i), 16777619);
    b = Math.imul(b, 33) ^ key.charCodeAt(i);
  }
  return [(a >>> 0) % size, (b >>> 0) % size];
}

/** Build visible/all estimates together so each term is hashed exactly once. */
export function createCostSketchPair(entries, slots = 4096) {
  const triples = new Uint8Array(directorySize);
  const all = [new Array(slots).fill(0), new Array(slots).fill(0)],
    visible = [new Array(slots).fill(0), new Array(slots).fill(0)];
  for (const [key, total, shown] of entries) {
    if (key.length === 5 && key.startsWith("g:") && total > 0) {
      const slot = asciiSlot(key.slice(2));
      if (slot >= 0) triples[slot >>> 1] |= Math.min(15, 32 - Math.clz32(total)) << ((slot & 1) * 4);
    }
    const positions = costSlots(key, slots);
    for (let i = 0; i < 2; i++) {
      const at = positions[i];
      all[i][at] = Math.min(0xffffffff, all[i][at] + total);
      visible[i][at] = Math.min(0xffffffff, visible[i][at] + shown);
    }
  }
  return { all, visible, asciiTriples: btoa(String.fromCharCode(...triples)) };
}
export function estimateCost(rows, key) {
  if (!Array.isArray(rows) || rows.length !== 2 || !rows[0]?.length || rows[0].length !== rows[1]?.length)
    return Infinity;
  return Math.min(...costSlots(key, rows[0].length).map((at, i) => rows[i][at]));
}
