import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import { packWriter } from "../../../scripts/search/search-pack.mjs";
import { recordKeys } from "../../../scripts/search/postings/search-postings-worker.mjs";
import { packPostings } from "../../../scripts/search/postings/search-postings-codec.mjs";
import { unpackPostings } from "../../../src/shared/search/search-core.mjs";
import { updateGramCosts } from "../../../src/shared/search/search-cost.mjs";
import { settledResults } from "../../execution/work-budget.mjs";
import { digest } from "../../storage/content-identity.mjs";
import { loadSearchBaseRelease } from "./search-release.mjs";

const inflate = promisify(gunzip);

// A reader-side exclusion hides an occurrence but still delivers its original
// text. Keep record numbers stable so unrelated postings and packs survive a
// withdrawal. A unique occurrence with identical placement can keep its ID.
// Shared or moved occurrences get their replacement from the ordinary patch.
export async function retireBaseOccurrences({
  store,
  collection,
  directory,
  base,
  touched,
  partials,
  signal,
  compressionCache,
  counts,
}) {
  const release = await loadSearchBaseRelease(store, base.digest, collection);
  if (release.revision !== 3 || !release.filters) return null;
  const read = async (pack) => {
    const raw = [];
    for (const part of pack.parts ?? [pack]) {
      signal?.throwIfAborted();
      const bytes = await store.get(part.digest);
      if (!bytes)
        throw Object.assign(Error("missing search pack: " + part.file), {
          code: "SEARCH_RELEASE_UNAVAILABLE",
        });
      raw.push(await inflate(bytes));
    }
    return JSON.parse(raw.length === 1 ? raw[0] : Buffer.concat(raw));
  };
  const [meta] = await read(release.meta);
  const targets = meta.docs.map(({ f }) => touched.get(f));
  if (!targets.some(Boolean)) return { base };

  const outputs = {};
  const write = packWriter(directory, {
    signal,
    compressionCache,
    rewritingPack: true,
    writeResource: async ({ file, bytes }) => {
      outputs[file] = await store.put(bytes);
    },
  });
  // Bound the number of decompressed packs independently of collection size.
  const rewrite = async (packs, visit) => {
    const result = [];
    for (let at = 0; at < packs.length; at += 4) {
      signal?.throwIfAborted();
      const next = await settledResults(packs.slice(at, at + 4).map(visit));
      for (const group of next) result.push(...group);
    }
    return result;
  };
  const edits = new Map(),
    vocabulary = new Set(meta.vocabulary),
    affected = new Map(),
    updated = new Map();
  const changeText = (row, text) => {
    const old = recordKeys(row.t, new Set(), new Set());
    const next = recordKeys(text, new Set(), vocabulary);
    const edit = (key, present) => {
      if (!edits.has(key)) edits.set(key, new Map());
      edits.get(key).set(row.id, present);
    };
    for (const key of old) if (!next.has(key)) edit(key, false);
    for (const key of next) if (!old.has(key)) edit(key, true);
    row.t = text;
  };
  const replace = (row) => {
    if (row.o.length !== 1) return false;
    const [doc, id, section, folded, kind, source, role] = row.o[0];
    const name = meta.docs[doc].f,
      previous = meta.sections[section];
    const block = partials.get(name).blocks.find((b) => b.id === id);
    if (
      !block ||
      !!folded !== !!block.folded ||
      (block.kind ?? "prose") !== kind ||
      (block.source ?? "") !== source ||
      (block.role ?? "") !== role ||
      previous.slug !== block.slug ||
      previous.title !== block.title ||
      previous.d !== block.d ||
      JSON.stringify(previous.crumb) !== JSON.stringify(block.crumb)
    )
      return false;
    changeText(row, block.txt);
    if (!updated.has(name)) updated.set(name, new Set());
    updated.get(name).add(id);
    return true;
  };
  const usedSections = new Set(),
    usedSources = new Set();
  let retired = 0,
    orphaned = 0;
  release.texts = await rewrite(release.texts, async (pack) => {
    const rows = await read(pack);
    let changed = false;
    for (const row of rows) {
      const before = row.o;
      if (before.some(([doc, id]) => targets[doc]?.has(id))) {
        changed = true;
        if (!replace(row)) {
          row.o = before.filter(([doc, id]) => !targets[doc]?.has(id));
          retired += before.length - row.o.length;
          affected.set(row.id, row.o);
          if (!row.o.length) {
            changeText(row, "");
            orphaned++;
          }
        }
      }
      for (const occurrence of row.o) {
        usedSections.add(occurrence[2]);
        if (occurrence[5]) usedSources.add(occurrence[5]);
      }
    }
    return changed ? write(rows, (r) => r.id) : [pack];
  });
  if (!retired && !updated.size) return { base };

  // Shared text keeps its postings, but its document, kind, source or visible
  // facet can lose its final occurrence independently of other facets.
  if (retired)
    release.facets = await rewrite(release.facets, async (pack) => {
      const rows = await read(pack),
        next = [];
      for (const [key, encoded] of rows) {
        const keep = (id, visible) =>
          !affected.has(id) ||
          affected
            .get(id)
            .some(
              ([doc, , , folded, kind, source]) =>
                (!visible || !folded) &&
                (key === "d:" + collection + "/" + meta.docs[doc].f ||
                  key === "k:" + kind ||
                  (source && key === "s:" + source)),
            );
        const all = unpackPostings(encoded).filter((id) => keep(id, false));
        if (!all.length) continue;
        const visible = unpackPostings(encoded, false).filter((id) => keep(id, true));
        next.push([key, packPostings(all) + "~" + packPostings(visible)]);
      }
      return write(next, (r) => r[0]);
    });

  // Assign gap insertions to the following pack. Keys outside the old
  // vocabulary at either end must also be represented after the edit.
  const keys = [...edits.keys()].sort(),
    sizes = new Map();
  let cursor = 0;
  const packs = release.terms.length ? release.terms : [null];
  release.terms = await rewrite(packs, async (pack) => {
    const start = cursor;
    while (cursor < keys.length && (pack === packs.at(-1) || keys[cursor] <= pack.last)) cursor++;
    if (start === cursor) return pack ? [pack] : [];
    const changed = keys.slice(start, cursor);
    const rows = pack ? await read(pack) : [];
    const next = new Map(rows.map((row) => [row[0], row]));
    for (const key of changed) {
      const ids = new Set(next.has(key) ? unpackPostings(next.get(key)[1]) : []);
      for (const [id, present] of edits.get(key)) {
        if (present) ids.add(id);
        else ids.delete(id);
      }
      sizes.set(key, ids.size);
      if (ids.size) next.set(key, [key, packPostings([...ids].sort((a, b) => a - b)), ids.size]);
      else {
        next.delete(key);
        if (key.startsWith("w:")) vocabulary.delete(key.slice(2));
      }
    }
    return write(
      [...next.keys()].sort().map((key) => next.get(key)),
      (r) => r[0],
      { postings: true },
    );
  });
  // Slot numbers are embedded in surviving tuples. Refresh exact absence
  // proofs, leaving approximate costs as ordering hints.
  updateGramCosts(meta.costs, sizes);
  meta.sections = meta.sections.map((section, i) => (usedSections.has(i) ? section : null));
  meta.sources = meta.sources.filter((source) => usedSources.has(source));
  meta.vocabulary = [...vocabulary].sort();
  [release.meta] = await write([meta], () => 0);
  release.occurrences -= retired;
  delete release.version;
  release.version = digest(JSON.stringify(release));
  const hash = await store.put(JSON.stringify(release));
  counts.searchBaseOccurrencesRetired = retired;
  counts.searchBaseRecordsRetired = orphaned;
  counts.searchBaseRecordsUpdated = [...updated.values()].reduce((n, ids) => n + ids.size, 0);
  counts.searchBaseTermsUpdated = edits.size;
  counts.searchBasePacksWritten = Object.keys(outputs).length;
  return { base: { file: `search-release-${hash}.json`, digest: hash }, outputs, updated };
}
