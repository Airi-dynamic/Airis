/** Optional acceleration using validated static language-service answers only. */
import { loadPrebuiltProject } from "../../symbols/reader/symbols-consumer.mjs";
import { NavigationGraph, OCCURRENCE_WINDOW } from "../../symbols/symbols-graph.mjs";
import { cachePath } from "../../storage/cache/cache-layout.mjs";
import { digest } from "../../storage/content-identity.mjs";

async function symbolIndex(root, session, identity) {
  session.semantic ??= new Map();
  const key = identity.project + ":" + (identity.variant ?? "");
  if (!session.semantic.has(key))
    session.semantic.set(
      key,
      (async () => {
        const cache = cachePath(root, "symbols"),
          graph = new NavigationGraph(cache);
        const loaded = await loadPrebuiltProject(
          cache,
          identity.project,
          session.lock.projects[identity.project],
          { full: false, display: false },
        );
        let index = loaded.value;
        if (index.variants) {
          if (!identity.variant || !index.variants[identity.variant])
            throw Error("semantic variant must be explicit");
          index = await graph.read(index.variants[identity.variant]);
        }
        const memo = new Map();
        const lookup = (table, value) => {
          const key = table.hash + ":" + value;
          if (!memo.has(key)) memo.set(key, graph.lookup(table, value));
          return memo.get(key);
        };
        return { graph, index, lookup, root: loaded.ref.hash };
      })().catch((error) => ({ error: error.message })),
    );
  return session.semantic.get(key);
}

export async function sourceSymbolAnchors(root, session, current, firstLine) {
  const loaded = await symbolIndex(root, session, current.identity);
  if (loaded.error) return { status: "unavailable", reason: loaded.error };
  const { graph, index, lookup } = loaded;
  try {
    const ref = await lookup(index.files, current.identity.file);
    if (!ref) return { status: "uncovered", index: loaded.root };
    const file = await graph.read(ref);
    if (file.hash !== digest(current.text)) throw Error("semantic/source snapshot digest mismatch");
    const rows = current.text.split("\n"),
      start = Buffer.byteLength(rows.slice(0, firstLine - 1).join("\n")) + (firstLine > 1 ? 1 : 0);
    const end = start + Buffer.byteLength(rows.slice(firstLine - 1, firstLine + 1).join("\n"));
    const size = file.occurrenceWindow ?? OCCURRENCE_WINDOW,
      occurrences = new Map();
    for (let bucket = Math.floor(start / size); bucket <= Math.floor(end / size); bucket++) {
      const page = await lookup(file.occurrences, String(bucket));
      if (page)
        for (const item of (await graph.read(page)).items)
          if (item.symbol && item.start >= start && item.start < end) occurrences.set(item.symbol, item);
    }
    const anchors = [];
    for (const [id, occurrence] of [...occurrences].slice(0, 8)) {
      const symbol = await lookup(index.symbols, id);
      if (!symbol) throw Error("dangling semantic source anchor");
      anchors.push({
        id,
        name: symbol.name,
        identities: symbol.identities ?? [],
        stability: symbol.identities?.length ? "language-service-identity" : "snapshot-position-only",
        start: occurrence.start,
        end: occurrence.end,
      });
    }
    return {
      status: anchors.length ? "verified" : "no-result",
      index: loaded.root,
      anchors,
      truncated: occurrences.size > 8,
    };
  } catch (error) {
    return { status: "failed", index: loaded.root, reason: error.message };
  }
}

/** Retained raw identities are usable across snapshots; positional IDs are not. */
export async function semanticRelocationCandidates(root, session, identity, semantic) {
  const wanted = new Set(
    (semantic?.anchors ?? [])
      .filter((a) => a.stability === "language-service-identity")
      .flatMap((a) => a.identities),
  );
  if (!wanted.size) return { status: "unsupported", candidates: [] };
  const loaded = await symbolIndex(root, session, identity);
  if (loaded.error) return { status: "unavailable", reason: loaded.error, candidates: [] };
  loaded.identities ??= (async () => {
    const byIdentity = new Map();
    async function visit(ref) {
      const table = await loaded.graph.read(ref);
      if (table.entries)
        for (const [id, symbol] of table.entries)
          for (const usr of symbol.identities ?? []) {
            const list = byIdentity.get(usr) ?? [];
            if (symbol.query) list.push({ id, name: symbol.name, ...symbol.query });
            byIdentity.set(usr, list);
          }
      else for (const child of Object.values(table.children)) await visit(child);
    }
    await visit(loaded.index.symbols);
    return byIdentity;
  })();
  const identities = await loaded.identities;
  return {
    status: "candidates",
    index: loaded.root,
    candidates: [...wanted].flatMap((usr) =>
      (identities.get(usr) ?? []).map((item) => ({ ...item, identity: usr })),
    ),
  };
}
