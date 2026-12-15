import { parseFragment } from "parse5";
import { setImmediate as yieldIO } from "node:timers/promises";
import path from "node:path";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { serializedArrayValues, serializedMember } from "../storage/trees/serialized-member-cursor.mjs";
import { LogicalRangeWriter, logicalTextChunks } from "./storage/logical-range-writer.mjs";
import { LogicalAddressWriter } from "./composition/logical-addresses.mjs";
import { logicalAddressFile } from "../../src/shared/logical/logical-addresses.mjs";
import { GramFilterBuilder } from "../../src/shared/search/search-gram-filter.mjs";
import { tocSearchFields } from "../../src/shared/search/toc-search-text.mjs";
import {
  summarizeSourceLocations,
  tocSourceLocations,
} from "../../src/shared/source/source-location-summary.mjs";
import { LogicalOutputCatalog } from "./storage/logical-output-catalog.mjs";
import { storeRangePositions } from "./storage/logical-range-positions.mjs";

const attr = (node, name) => node.attrs?.find((row) => row.name === name)?.value;
const outlineTree = {
  text: (node) => (node.nodeName === "#text" ? node.value : null),
  children: (node) => node.childNodes ?? [],
  attribute: attr,
};
function searchable(node) {
  if (node.nodeName === "#text") return node.value;
  const classes = (attr(node, "class") ?? "").split(/\s+/u);
  if (
    attr(node, "data-search-ignore") !== undefined ||
    (attr(node, "hidden") !== undefined && !classes.includes("toc-details"))
  )
    return "";
  const text = (node.childNodes ?? []).map(searchable).join("");
  return node.tagName === "code" ||
    classes.some((name) =>
      [
        "toc-section-title",
        "toc-section-summary",
        "toc-section-symbols",
        "toc-section-file",
        "toc-section-line",
      ].includes(name),
    )
    ? ` ${text} `
    : text;
}

/** Consume the normal renderer's exact outline rows, including rich labels
 * and authored parent/partition identities. No parallel outline renderer. */
export function* serializedOutlineEntries(markup, navigation) {
  let records;
  if (markup.startsWith("{")) {
    if (serializedMember(markup, "version") !== "2") throw Error("Logical outline row version differs");
    records = serializedArrayValues(markup, "rows");
  } else {
    // Standalone historical sidecars predate native row boundaries.
    records = (parseFragment(markup, { sourceCodeLocationInfo: true })
      .childNodes.find((node) => node.tagName === "ul")
      ?.childNodes.filter((node) => node.tagName === "li")
      .map((node) => markup.slice(node.sourceCodeLocation.startOffset, node.sourceCodeLocation.endOffset)) ??
      [])[Symbol.iterator]();
  }
  for (const section of serializedArrayValues(navigation, "sections")) {
    const next = records.next();
    if (next.done) throw Error("Logical outline lost its navigation projection");
    yield { section, html: next.value };
  }
  if (!records.next().done) throw Error("Logical outline has unbound navigation rows");
}

/** The public row protocol is unchanged. A private disk spool resolves subtree
 * ends with a heading-depth frontier; original ordinals are then emitted into
 * ordinary authenticated range pages. No all-heading ends/records table stays
 * resident. Variable fields are persisted before they enter that spool. */
export async function storeLogicalOutlineRows(options) {
  const catalog = await LogicalOutputCatalog.open(options.store, options.signal);
  try {
    return await compileLogicalOutlineRows(options, catalog);
  } finally {
    await catalog.dispose();
  }
}

async function compileLogicalOutlineRows({ entries, store, signal, onWork, coordinateVersion = 1 }, catalog) {
  const pending = new Map();
  let pendingBytes = 0;
  const emit = (bytes, hash) => {
    const name = logicalAddressFile(hash);
    if (!catalog.has(hash) && !pending.has(hash)) {
      pending.set(hash, bytes);
      pendingBytes += bytes.length;
    }
    return name;
  };
  const drain = async (force = false) => {
    signal?.throwIfAborted();
    if (!force && pendingBytes < 1024 ** 2) return;
    for (const [hash, bytes] of pending) {
      if ((await store.put(bytes)) !== hash) throw Error("Logical outline publication changed");
      catalog.include(hash);
    }
    pending.clear();
    pendingBytes = 0;
  };
  const text = async (value) => {
    const writer = new LogicalRangeWriter(emit, { inlineBytes: 4096 });
    for (const chunk of logicalTextChunks(value)) {
      writer.append(chunk, chunk.length);
      await drain();
    }
    return writer.finish();
  };
  const rows = new LogicalRangeWriter(emit, { inlineBytes: 4096 });
  const geometry = new LogicalRangeWriter(emit, { inlineBytes: 4096 });
  const searchLevels = [];
  const searchPage = (rows) => {
    const writer = new LogicalRangeWriter(emit, { inlineBytes: 4096 });
    for (const row of rows) {
      const { from, to, ...local } = row;
      writer.append(coordinateVersion === 2 ? local : row, coordinateVersion === 2 ? to - from : 1);
    }
    return writer.finish();
  };
  const addSearch = (entry, level = 0) => {
    const pending = (searchLevels[level] ??= []);
    pending.push(entry);
    if (pending.length === 32) flushSearch(level);
  };
  const flushSearch = (level) => {
    const pending = searchLevels[level];
    if (!pending?.length) return;
    const aggregate = new GramFilterBuilder();
    for (const entry of pending) aggregate.merge(entry.filter);
    searchLevels[level] = [];
    addSearch(
      {
        from: pending[0].from,
        to: pending.at(-1).to,
        filter: aggregate.finish(),
        children: searchPage(pending),
      },
      level + 1,
    );
  };
  const finishSearch = () => {
    for (let level = 0; level < searchLevels.length; level++) {
      const pending = searchLevels[level];
      if (!pending?.length) continue;
      if (!searchLevels.slice(level + 1).some((rows) => rows.length)) return searchPage(pending);
      flushSearch(level);
    }
    return searchPage([]);
  };
  let searchKeys = new GramFilterBuilder(),
    searchFrom = 0;
  const addresses = new LogicalAddressWriter({
    store,
    signal,
    emit: (bytes, hash) => {
      const name = logicalAddressFile(hash);
      catalog.include(hash);
      return name;
    },
  });
  signal?.throwIfAborted();
  await mkdir(store.root, { recursive: true });
  const directory = await mkdtemp(path.join(store.root, "logical-outline-"));
  let database;
  try {
    database = new DatabaseSync(path.join(directory, "outline.sqlite"));
    database.exec(
      "PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-4096; CREATE TABLE rows(ordinal INTEGER PRIMARY KEY,value TEXT NOT NULL,finish INTEGER,sourceSummary TEXT); BEGIN",
    );
    database.exec(
      "CREATE TABLE position_anchors(key TEXT PRIMARY KEY,ordinal INTEGER NOT NULL) WITHOUT ROWID",
    );
    const addAnchor = database.prepare("INSERT OR IGNORE INTO position_anchors VALUES(?,?)");
    const insert = database.prepare("INSERT INTO rows(ordinal,value) VALUES(?,?)"),
      close = database.prepare("UPDATE rows SET finish=?,sourceSummary=? WHERE ordinal=?"),
      parents = [],
      depth = { min: null, max: null, count: 0 };
    const addSources = (target, locations) => {
      for (const { file, lines } of locations) {
        const ranges = target.get(file) ?? new Set();
        for (const line of lines) ranges.add(line);
        target.set(file, ranges);
      }
    };
    const closeParent = async (end) => {
      const { ordinal, sources, inherited } = parents.pop();
      let summary = null;
      if (inherited) {
        const locations = Array.from(sources, ([file, lines]) => ({ file, lines: [...lines] }));
        const wire = JSON.stringify(summarizeSourceLocations(locations));
        summary = Buffer.byteLength(wire) > 4096 ? JSON.stringify(await text(wire)) : wire;
      }
      close.run(end, summary, ordinal);
    };
    let count = 0;
    for await (const { section, html, text: projectedText, disclosure, navigation } of entries) {
      signal?.throwIfAborted();
      if (!(count % 256)) await yieldIO();
      const index = count++,
        fragment = parseFragment(html);
      while (
        parents.length &&
        (section.parent === undefined
          ? parents.at(-1).depth >= section.depth
          : parents.at(-1).id !== section.parent)
      )
        await closeParent(index);
      const item = fragment.childNodes.find((node) => node.tagName === "li");
      if (attr(item, "data-section-id") !== section.id) throw Error("Logical outline identity differs");
      const locations =
        section.depth > 1
          ? tocSourceLocations(
              attr(item, "data-toc-files"),
              attr(item, "data-toc-locations"),
              attr(item, "data-toc-lines"),
            )
          : [];
      if (locations.length)
        for (const parent of parents) {
          if (parent.depth === 1) continue;
          addSources(parent.sources, locations);
          parent.inherited = true;
        }
      const sources = new Map();
      addSources(sources, locations);
      parents.push({ id: section.id, ordinal: index, depth: section.depth, sources, inherited: false });
      const searchFields = tocSearchFields(item, outlineTree);
      const searchableText =
        projectedText ??
        (item.childNodes ?? [])
          .filter(
            (node) =>
              node.tagName === "a" || (attr(node, "class") ?? "").split(/\s+/u).includes("toc-details"),
          )
          .map(searchable)
          .join(" ")
          .replace(/\s+/gu, " ")
          .trim();
      const record = {
        id: section.id,
        depth: section.depth,
        parent: section.parent,
        part: section.part,
        title: await text(section.title),
        // A normal rich title arrives with its row. Exceptional large authored
        // titles keep range delivery; the outline itself remains paginated.
        html: Buffer.byteLength(html) <= 16 * 1024 ? html : await text(html),
        text: await text(searchableText),
        searchFields,
        ...(disclosure === undefined ? {} : { disclosure }),
        ...(navigation === undefined ? {} : { navigation }),
      };
      insert.run(index, JSON.stringify(record));
      depth.min = Math.min(depth.min ?? section.depth, section.depth);
      depth.max = Math.max(depth.max ?? section.depth, section.depth);
      depth.count++;
      const coordinate = coordinateVersion === 2 ? {} : { ordinal: index };
      geometry.append(coordinate, 74);
      for (const value of new Set([searchableText, ...Object.values(searchFields).flat()])) {
        const normalized = value.normalize("NFC").toLowerCase();
        for (const size of [1, 2, 3])
          for (let at = 0; at + size <= normalized.length; at++)
            searchKeys.add(normalized.slice(at, at + size));
      }
      if (index - searchFrom === 31) {
        addSearch({ from: searchFrom, to: index + 1, filter: searchKeys.finish() });
        searchKeys = new GramFilterBuilder();
        searchFrom = index + 1;
      }
      if (coordinateVersion === 2) addAnchor.run(section.id, index);
      else await addresses.append(section.id, index);
      await drain();
    }
    while (parents.length) await closeParent(count);
    database.exec("COMMIT");
    if (searchFrom < count) addSearch({ from: searchFrom, to: count, filter: searchKeys.finish() });
    for (const row of database
      .prepare("SELECT ordinal,value,finish,sourceSummary FROM rows ORDER BY ordinal")
      .iterate()) {
      signal?.throwIfAborted();
      rows.append({
        ...JSON.parse(row.value),
        sourceSummary: row.sourceSummary === null ? null : JSON.parse(row.sourceSummary),
        ...(coordinateVersion === 2 ? { span: row.finish - row.ordinal } : { end: row.finish }),
      });
      await drain();
    }
    const root = rows.finish(),
      layout = geometry.finish(),
      index = await addresses.finish();
    await drain(true);
    const positions =
      coordinateVersion === 2
        ? await storeRangePositions({
            store,
            root,
            catalog,
            signal,
            anchors: (function* () {
              for (const row of database.prepare("SELECT key,ordinal FROM position_anchors").iterate())
                yield [row.key, row.ordinal];
            })(),
          })
        : null;
    const manifest = {
      version: coordinateVersion === 2 ? 3 : 2,
      root,
      geometry: layout,
      depths: { all: depth },
      search: finishSearch(),
      fieldSearch: true,
      ...(coordinateVersion === 2 ? { positions } : { index }),
    };
    await drain(true);
    onWork?.({ logicalOutlineRows: count, logicalOutlineDepth: depth.max ?? 0 });
    return { manifest, outputs: await catalog.finish() };
  } finally {
    try {
      await addresses.dispose();
    } finally {
      try {
        database?.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  }
}
