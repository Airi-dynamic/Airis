/** A conservative, fixed-size gram synopsis for immutable search runs.
 * False positives only cause extra IO. The same UTF-16 code units are hashed
 * in Node and the browser, including isolated surrogate grams and NUL.
 */
const BYTES = 8192;
const MASK = BYTES * 8 - 1;
const ENCODED_LENGTH = Math.ceil(BYTES / 3) * 4;

function positions(gram) {
  let first = 2166136261;
  let second = 0x9e3779b9;
  for (let i = 0; i < gram.length; i++) {
    const unit = gram.charCodeAt(i);
    first = Math.imul(first ^ unit, 16777619);
    second = Math.imul(second ^ unit, 2246822519);
  }
  second |= 1;
  return [first & MASK, (first + second) & MASK, (first + Math.imul(second, 3)) & MASK];
}

export function validGramFilter(value) {
  if (typeof value !== "string" || value.length !== ENCODED_LENGTH || !/^[A-Za-z0-9+/]+=$/.test(value))
    return false;
  try {
    return atob(value).length === BYTES;
  } catch {
    return false;
  }
}

export class GramFilterBuilder {
  #bits = new Uint8Array(BYTES);
  add(gram) {
    for (const position of positions(gram)) this.#bits[position >>> 3] |= 1 << (position & 7);
  }
  merge(encoded) {
    if (!validGramFilter(encoded)) throw Error("invalid search gram filter");
    const bits = atob(encoded);
    for (let index = 0; index < BYTES; index++) this.#bits[index] |= bits.charCodeAt(index);
  }
  finish() {
    return btoa(String.fromCharCode(...this.#bits));
  }
}
export function gramFilterFromKeys(keys) {
  const builder = new GramFilterBuilder();
  for (const key of keys) if (key.startsWith("g:")) builder.add(key.slice(2));
  return builder.finish();
}

export function gramFilterMayContain(encoded, grams) {
  if (!validGramFilter(encoded)) throw Error("invalid search gram filter");
  const bits = atob(encoded);
  for (const gram of grams)
    for (const position of positions(gram))
      if (!(bits.charCodeAt(position >>> 3) & (1 << (position & 7)))) return false;
  return true;
}
