import { deserialize } from "node:v8";
import { digest, canonical } from "../../storage/content-identity.mjs";
import {
  PreparedWebUnitError,
  validatePreparedWebAnalysis,
} from "../../article/regions/prepared-web-unit.mjs";
import { literalSourceOccurrencesValid } from "../syntax/literal-source-occurrences.mjs";

const VERSION = 2;
const hash = /^[a-f0-9]{64}$/u;
const natural = (value) => Number.isSafeInteger(value) && value >= 0;
const invalid = (message, cause) => {
  throw new PreparedWebUnitError("prose-group", message, cause);
};

/** The same serializable reference contract is used by document admission,
 * cache restoration and the production reader. Old literals need no evidence. */
export function isStructuredProseLiteral(part) {
  if (part?.kind !== "literal" || typeof part.text !== "string") return false;
  if (!literalSourceOccurrencesValid(part)) return false;
  if (!Object.hasOwn(part, "preparedWeb")) return true;
  const ref = part.preparedWeb;
  if (
    !ref ||
    ![1, VERSION].includes(ref.version) ||
    typeof ref.group !== "string" ||
    !hash.test(ref.group) ||
    !natural(ref.bytes) ||
    !ref.bytes ||
    !Array.isArray(ref.regions) ||
    !ref.regions.length
  )
    return false;
  let previous = 0;
  for (const region of ref.regions) {
    if (
      !region ||
      !natural(region.from) ||
      !natural(region.to) ||
      region.from < previous ||
      region.to <= region.from ||
      region.to > part.text.length ||
      !natural(region.index) ||
      typeof region.digest !== "string" ||
      !hash.test(region.digest)
    )
      return false;
    previous = region.to;
  }
  return true;
}

/** Batch existing compact Web analyses into one authenticated object per
 * document. Literal strings stay in the semantic plan; no second HAST is kept. */
export async function persistStructuredProse(store, parts) {
  const units = [],
    byDigest = new Map(),
    assignments = [];
  let occurrences = 0,
    codeUnits = 0,
    nodes = 0;
  for (const part of parts) {
    const regions = [];
    for (const { from, to, prepared } of part.structuredProse ?? []) {
      if (part.text.slice(from, to) !== prepared.html) invalid("producer source range mismatch");
      const htmlDigest = digest(prepared.html);
      let index = byDigest.get(htmlDigest);
      if (index === undefined) {
        index = units.length;
        byDigest.set(htmlDigest, index);
        validatePreparedWebAnalysis(prepared.analysis, prepared.html.length);
        units.push({ htmlDigest, value: prepared.analysis });
      }
      regions.push({ from, to, index, digest: htmlDigest });
      occurrences++;
      codeUnits += prepared.html.length;
      nodes += prepared.counters.nodesInspected + prepared.counters.generatedNodes;
    }
    delete part.structuredProse;
    if (regions.length) assignments.push({ part, regions });
  }
  if (units.length) {
    // V8 encoding preserves object sharing and string representation. Equal
    // analyses can otherwise acquire different CAS addresses after local edits.
    // This is pure structural data; canonical JSON is its durable identity.
    const bytes = Buffer.from(canonical({ version: VERSION, units }));
    const group = await store.put(bytes);
    for (const { part, regions } of assignments)
      part.preparedWeb = { version: VERSION, group, bytes: bytes.length, regions };
    return {
      frontendStructuredProseGroups: 1,
      frontendStructuredProseBytes: bytes.length,
      frontendStructuredProseUnits: occurrences,
      frontendStructuredProseUniqueUnits: units.length,
      frontendStructuredProseCodeUnits: codeUnits,
      frontendStructuredProseAdaptVisitedNodes: nodes,
    };
  }
  return { frontendStructuredProseGroups: 0, frontendStructuredProseUnits: 0 };
}

/** One assembly-local read/decode cache, not a process-global success cache.
 * The same group serves all literal ranges; each occurrence gets an owned
 * clone because the page merge relocates its generated offsets in place. */
export function createStructuredProseReader(store) {
  const groups = new Map(),
    verified = new WeakSet();
  const work = {
    semanticProseGroupReads: 0,
    semanticProseGroupBytes: 0,
    semanticProseUnits: 0,
    semanticProseCodeUnits: 0,
    semanticProsePresentationFallbacks: 0,
    semanticProseCloneCount: 0,
    semanticProseCloneMs: 0,
    semanticProseReadDecodeMs: 0,
  };
  const load = (reference) => {
    let pending = groups.get(reference.group);
    if (!pending) {
      pending = (async () => {
        const started = performance.now();
        const bytes = await store.get(reference.group);
        if (!bytes || bytes.length !== reference.bytes) invalid("missing or corrupt analysis group");
        work.semanticProseGroupReads++;
        work.semanticProseGroupBytes += bytes.length;
        let decoded;
        try {
          decoded = reference.version === 1 ? deserialize(bytes) : JSON.parse(bytes.toString("utf8"));
        } catch (error) {
          invalid("invalid encoding", error);
        }
        if (
          decoded?.version !== reference.version ||
          (reference.version === 1 && decoded.engine !== process.versions.v8) ||
          !Array.isArray(decoded.units)
        )
          invalid("incompatible analysis group");
        work.semanticProseReadDecodeMs += performance.now() - started;
        return { units: decoded.units, bytes: bytes.length };
      })();
      groups.set(reference.group, pending);
      pending.catch(() => groups.delete(reference.group));
    }
    return pending;
  };
  const inspect = async (part, visit) => {
    if (!isStructuredProseLiteral(part)) invalid("invalid reference");
    if (!Object.hasOwn(part, "preparedWeb")) return;
    const ref = part.preparedWeb;
    const group = await load(ref);
    if (group.bytes !== ref.bytes) invalid("analysis size mismatch");
    for (const region of ref.regions) {
      const entry = group.units[region.index];
      if (
        !entry ||
        entry.htmlDigest !== region.digest ||
        digest(part.text.slice(region.from, region.to)) !== region.digest ||
        entry.value?.htmlUnits !== region.to - region.from
      )
        invalid("analysis differs from literal source");
      if (!verified.has(entry)) {
        validatePreparedWebAnalysis(entry.value, region.to - region.from);
        verified.add(entry);
      }
      visit?.(region, entry.value);
    }
  };
  return {
    work,
    // Cache restoration needs the complete proof, not mutable analysis clones.
    verify: (part) => inspect(part),
    async read(part, html) {
      const regions = [];
      await inspect(part, (region, value) => {
        if (html === part.text) {
          const started = performance.now();
          regions.push({ from: region.from, to: region.to, value: structuredClone(value) });
          work.semanticProseCloneCount++;
          work.semanticProseCloneMs += performance.now() - started;
        }
      });
      if (html !== part.text)
        work.semanticProsePresentationFallbacks += part.preparedWeb?.regions.length ?? 0;
      else {
        work.semanticProseUnits += regions.length;
        work.semanticProseCodeUnits += regions.reduce((sum, region) => sum + region.to - region.from, 0);
      }
      return regions;
    },
  };
}
