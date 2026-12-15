/** Advisory page-presentation reuse for a proven plain paragraph edit.
 * The two presentation passes only inspect markup/code; they leave an ordinary
 * top-level paragraph and the fixed source-digest fields byte-for-byte alone.
 * Reconstructing the exact new raw page proves no other input changed.
 */
const digestPattern = /^[a-f0-9]{64}$/u;
// Same boundary as the syntax session's plain paragraph (markdown-syntax.mjs):
// none of these characters is markup to either presentation pass.
const safeText = /^[\p{L}\p{N}](?:[\p{L}\p{N} ,，、。！？：；]*[\p{L}\p{N}，、。！？：；])?$/u;
const slotPattern = /\/\*airi-page-slot:([a-f0-9]{64}):(css|clientJS|diagramJS)\*\//gu;

function pageSlots(input) {
  const matches = [...input.matchAll(slotPattern)];
  if (matches.length < 2 || matches.length > 3) return null;
  const identity = matches[0][1],
    slots = new Map();
  for (const match of matches) {
    if (match[1] !== identity || slots.has(match[2])) return null;
    slots.set(match[2], match[0]);
  }
  return slots.has("css") && slots.has("clientJS") ? slots : null;
}

const escapePattern = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

function applyPlan(input, ranges, replacements) {
  if (!Array.isArray(ranges)) return null;
  const counts = new Map();
  const parts = [];
  let cursor = 0;
  for (const range of ranges) {
    const replacement = replacements.get(range?.name);
    if (
      !replacement ||
      !Number.isSafeInteger(range.at) ||
      range.at < cursor ||
      input.slice(range.at, range.at + replacement.old.length) !== replacement.old
    )
      return null;
    parts.push(input.slice(cursor, range.at), replacement.next);
    cursor = range.at + replacement.old.length;
    counts.set(range.name, (counts.get(range.name) ?? 0) + 1);
  }
  if ([...replacements].some(([name, value]) => counts.get(name) !== value.count)) return null;
  parts.push(input.slice(cursor));
  return parts.join("");
}

/** Positions are reusable only because every permitted substitution has the
 * same UTF-16 length. Validate each old slice and prove the entire next raw
 * page by equality before applying the corresponding prepared-page ranges. */
function patchWithPlan(previous, nextRaw, hint, oldTag, newTag) {
  const plan = previous.plan;
  if (
    !Array.isArray(plan?.raw) ||
    !Array.isArray(plan?.prepared) ||
    previous.raw.length !== plan.rawLength ||
    previous.prepared.length !== plan.preparedLength ||
    nextRaw.length !== plan.rawLength
  )
    return null;
  const slots = new Map();
  let oldIdentity, newIdentity;
  for (const range of plan.raw) {
    if (!range?.name?.startsWith("slot-")) continue;
    const name = range.name.slice(5);
    if (!["css", "clientJS", "diagramJS"].includes(name) || slots.has(name)) return null;
    const length = "/*airi-page-slot:".length + 64 + 1 + name.length + 2;
    const old = previous.raw.slice(range.at, range.at + length);
    const next = nextRaw.slice(range.at, range.at + length);
    const oldMatch = /^\/\*airi-page-slot:([a-f0-9]{64}):(css|clientJS|diagramJS)\*\/$/u.exec(old);
    const newMatch = /^\/\*airi-page-slot:([a-f0-9]{64}):(css|clientJS|diagramJS)\*\/$/u.exec(next);
    if (!oldMatch || !newMatch || oldMatch[2] !== name || newMatch[2] !== name) return null;
    if ((oldIdentity && oldIdentity !== oldMatch[1]) || (newIdentity && newIdentity !== newMatch[1]))
      return null;
    oldIdentity = oldMatch[1];
    newIdentity = newMatch[1];
    slots.set(name, { old, next, count: 1 });
  }
  if (!slots.has("css") || !slots.has("clientJS") || slots.size < 2 || slots.size > 3) return null;
  const replacements = new Map([...slots].map(([name, value]) => [`slot-${name}`, value]));
  replacements.set("paragraph", { old: oldTag, next: newTag, count: 1 });
  replacements.set("full-digest", { old: hint.oldDigest, next: hint.newDigest, count: 2 });
  replacements.set("digest-prefix", {
    old: hint.oldDigest.slice(0, 12),
    next: hint.newDigest.slice(0, 12),
    count: 1,
  });
  const raw = applyPlan(previous.raw, plan.raw, replacements);
  if (raw !== nextRaw) return null;
  return applyPlan(previous.prepared, plan.prepared, replacements);
}

export function patchPresentationHtml(previous, nextRaw, hint, onReject = () => {}, onPlan = () => {}) {
  if (
    !previous ||
    typeof previous.raw !== "string" ||
    typeof previous.prepared !== "string" ||
    typeof nextRaw !== "string" ||
    !digestPattern.test(hint?.oldDigest) ||
    !digestPattern.test(hint?.newDigest) ||
    hint.oldDigest === hint.newDigest ||
    !safeText.test(hint?.oldText) ||
    !safeText.test(hint?.newText) ||
    hint.oldText === hint.newText ||
    hint.oldText.length !== hint.newText.length
  ) {
    onReject("hint");
    return null;
  }
  const oldTag = `<p>${hint.oldText}</p>`,
    newTag = `<p>${hint.newText}</p>`;
  const planned = patchWithPlan(previous, nextRaw, hint, oldTag, newTag);
  if (planned !== null) {
    onPlan(previous.plan, true);
    return planned;
  }
  const oldSlots = pageSlots(previous.raw),
    newSlots = pageSlots(nextRaw);
  if (!oldSlots || !newSlots || oldSlots.size !== newSlots.size) {
    onReject("slots");
    return null;
  }
  for (const name of oldSlots.keys())
    if (!newSlots.has(name)) {
      onReject("slots");
      return null;
    }
  // Long page strings are large enough that one scan matters. Match complete
  // slots and the paragraph before their digest/prefix substrings.
  const replacements = [
    ...[...oldSlots].map(([name, oldSlot]) => [oldSlot, newSlots.get(name), 1, `slot-${name}`]),
    [oldTag, newTag, 1, "paragraph"],
    [hint.oldDigest, hint.newDigest, 2, "full-digest"],
    [hint.oldDigest.slice(0, 12), hint.newDigest.slice(0, 12), 1, "digest-prefix"],
  ];
  // V8 may reject very long literal regexp alternatives. This is advisory
  // reuse: large paragraphs still compile through the complete page pipeline.
  if (oldTag.length > 16 * 1024) {
    onReject("paragraph-size");
    return null;
  }
  const pattern = new RegExp(replacements.map(([old]) => escapePattern(old)).join("|"), "gu");
  const byOld = new Map(replacements.map(([old, next, count, name]) => [old, { next, count, name }]));
  const replace = (input, phase) => {
    const counts = new Map();
    const ranges = [];
    const output = input.replace(pattern, (matched, at) => {
      const item = byOld.get(matched);
      counts.set(matched, (counts.get(matched) ?? 0) + 1);
      ranges.push({ at, name: item.name });
      return item.next;
    });
    for (const [old, , expected, name] of replacements)
      if (counts.get(old) !== expected) {
        onReject(`${phase}:${name}-count`);
        return null;
      }
    return { output, ranges };
  };
  const raw = replace(previous.raw, "raw");
  if (raw?.output !== nextRaw) {
    if (raw !== null) {
      let offset = 0;
      while (offset < raw.output.length && offset < nextRaw.length && raw.output[offset] === nextRaw[offset])
        offset++;
      onReject(`raw:mismatch:${offset}:${raw.output.length}:${nextRaw.length}`);
    }
    return null;
  }
  const prepared = replace(previous.prepared, "prepared");
  if (!prepared) return null;
  onPlan(
    {
      raw: raw.ranges,
      prepared: prepared.ranges,
      rawLength: previous.raw.length,
      preparedLength: previous.prepared.length,
    },
    false,
  );
  return prepared.output;
}
