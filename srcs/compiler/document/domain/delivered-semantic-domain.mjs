/** Audit actual delivered query domains. This proves coordinates, reachable
 * answers and declared bounds, not language-server parity or full-project
 * coverage. Outside these enumerated domains the answer remains not-covered. */
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { assertByteDomain } from "../../semantic/blocks/semantic-byte-domain.mjs";
export { assertByteDomain } from "../../semantic/blocks/semantic-byte-domain.mjs";

const relations = ["definitions", "declarations", "typeDefinitions", "implementations", "references"];
const features = [
  "outline",
  "diagnostics",
  "inlayHints",
  "documentHighlights",
  "callHierarchy",
  "typeHierarchy",
];
const states = new Set(["result", "queried-empty", "unsupported", "not-covered", "failed"]);
export function validateHoverDomain(item, file, bytes, ranges) {
  if (
    item.file !== file ||
    !["result", "empty"].includes(item.status) ||
    !/^[a-f0-9]{64}$/u.test(item.context ?? "")
  )
    throw Error("hover domain lacks successful context-bound query evidence");
  assertByteDomain(bytes, item.start, item.end);
  const at = item.queryOffset ?? item.start;
  assertByteDomain(bytes, at, at, { point: true });
  if (!ranges.some(([a, b]) => a <= at && at < b))
    throw Error("hover query is outside declared semantic scope");
  if (item.status === "result" && !item.markdown?.trim()) throw Error("result hover has no content");
  return {
    offset: at,
    start: item.start,
    end: item.end,
    context: item.context,
    status: item.status === "empty" ? "queried-empty" : "result",
  };
}

export async function auditDeliveredSemanticDomain(
  reader,
  { index, file, variant, budget = 200000, sourceCache, catalogProof, relationProof },
) {
  if (!Number.isSafeInteger(budget) || budget < 1) throw Error("invalid semantic audit budget");
  let work = 0;
  const tick = () => {
    if (++work > budget) throw Error("delivered semantic domain audit budget exhausted");
  };
  const selected = await reader.selected(index, variant, file);
  if (selected.variants) throw Error("semantic domain needs an explicit build variant");
  const root = await reader.read(selected.index),
    source = await reader.file(selected.index, file);
  const metadata = new Map([[file, source]]),
    sources = new Map();
  const meta = async (name) => {
    if (!metadata.has(name)) metadata.set(name, await reader.file(selected.index, name));
    return metadata.get(name);
  };
  const bytesFor = async (name) => {
    if (sources.has(name)) return sources.get(name);
    const m = await meta(name),
      parts = [];
    let end = 0;
    // Bytes another case already proved against this exact file identity are
    // reused; their window ticks are still charged, so `work` stays per case.
    const proven = sourceCache?.get(selected.index, name, m);
    if (proven) {
      for (let at = 0; at < proven.windows; at++) tick();
      sources.set(name, proven.bytes);
      return proven.bytes;
    }
    while (end < m.bytes) {
      tick();
      const p = await reader.query({ op: "source", index: selected.index, file: name, offset: end });
      const b = Buffer.from(p.text, "utf8");
      if (p.start !== end || p.end - p.start !== b.length || p.end <= end || p.end > m.bytes)
        throw Error("invalid delivered source window");
      parts.push(b);
      end = p.end;
    }
    const bytes = Buffer.concat(parts);
    if (bytes.length !== m.bytes || digest(bytes) !== m.hash)
      throw Error("delivered source content differs from file identity");
    sourceCache?.set(selected.index, name, m, { bytes, windows: parts.length });
    sources.set(name, bytes);
    return bytes;
  };
  const tables = new Map();
  const entries = async (ref, seen = new Set()) => {
    tick();
    if (seen.has(ref.hash)) throw Error("cyclic or duplicate semantic table");
    seen.add(ref.hash);
    if (tables.has(ref.hash)) return tables.get(ref.hash);
    const value = await reader.read(ref);
    if (value.kind !== "table") throw Error("expected semantic domain table");
    let rows = value.entries;
    if (!rows) {
      rows = [];
      for (const child of Object.values(value.children ?? {})) rows.push(...(await entries(child, seen)));
    }
    if (new Set(rows.map(([name]) => name)).size !== rows.length) throw Error("duplicate semantic table key");
    tables.set(ref.hash, rows);
    return rows;
  };
  const bytes = await bytesFor(file),
    scope = source.semanticScope;
  const chargedSources = new Set(sources.keys());
  if (
    !scope ||
    !["full", "partial", "ranges"].includes(scope.status) ||
    !Array.isArray(scope.ranges) ||
    !scope.ranges.length
  )
    throw Error("partial capability lacks an explicit file collection domain");
  let previous = -1;
  for (const [start, end] of scope.ranges) {
    assertByteDomain(bytes, start, end);
    if (start < previous) throw Error("overlapping semantic scope");
    previous = end;
  }
  const hovers = new Map();
  if (!source.hovers) throw Error("position hover domain not collected");
  for (const [, ref] of await entries(source.hovers)) {
    const page = await reader.read(ref);
    if (page.kind !== "hovers" || !Array.isArray(page.items)) throw Error("invalid hover domain page");
    for (const item of page.items) {
      tick();
      const domain = validateHoverDomain(item, file, bytes, scope.ranges);
      const id = keyOf(domain);
      const hash = keyOf(item);
      if (hovers.has(id) && hovers.get(id).hash !== hash) throw Error("conflicting hover answers");
      hovers.set(id, { ...domain, hash });
    }
  }
  const positionDomains = [...hovers.values()].sort((a, b) => a.offset - b.offset || a.start - b.start);
  const navigation = {};
  const symbols = new Set();
  for (const [, ref] of await entries(source.occurrences)) {
    const page = await reader.read(ref);
    if (!Array.isArray(page.items)) throw Error("invalid occurrence domain");
    for (const [start, end, target] of page.items) {
      tick();
      assertByteDomain(bytes, start, end);
      if (typeof target !== "string") throw Error("invalid occurrence identity");
      if (target.startsWith("s:")) symbols.add(target.slice(2));
    }
  }
  const location = async (item) => {
    tick();
    if (!item?.file) throw Error("navigation target lacks file identity");
    const target = await bytesFor(item.file);
    assertByteDomain(target, item.start, item.end, { point: true });
  };
  for (const action of relations) {
    const queries = [];
    for (const symbol of symbols) {
      let after;
      const cursors = new Set();
      let count = 0;
      let state;
      if (relationProof) {
        const { value } = await relationProof({
          reader,
          index: selected.index,
          symbol,
          action,
          budget,
          sourceCache,
        });
        // Reused work still consumes the original per-file audit budget. A
        // target's windows are charged once per case, not once per relation.
        for (let at = 0; at < value.steps; at++) tick();
        for (const target of value.sources) {
          if (!metadata.has(target.file))
            metadata.set(target.file, { hash: target.hash, bytes: target.bytes });
          if (!chargedSources.has(target.file)) {
            for (let at = 0; at < target.windows; at++) tick();
            chargedSources.add(target.file);
          }
        }
        queries.push(value.query);
        continue;
      }
      do {
        tick();
        const page = await reader.query({ op: "relations", index: selected.index, symbol, action, after });
        if (!Array.isArray(page.items)) throw Error("invalid navigation relation page");
        state = page.relationStatus ?? page.capabilities?.[action] ?? "legacy-unverified";
        if (["failed", "error"].includes(state)) throw Error("failed navigation query in delivered domain");
        for (const item of page.items) await location(item);
        count += page.items.length;
        after = page.after;
        if (after != null) {
          if (cursors.has(after)) throw Error("cyclic relation pagination");
          cursors.add(after);
        }
      } while (after != null);
      if (
        !["result", "queried-empty", "unsupported", "out-of-scope"].includes(state) ||
        (state === "result" && count === 0) ||
        (["queried-empty", "unsupported"].includes(state) && count !== 0)
      )
        throw Error(
          "unverified or inconsistent navigation query state: " +
            JSON.stringify({ file, action, symbol, state, count }),
        );
      queries.push({ symbol, state, count });
    }
    navigation[action] = { domain: "recorded-symbol-identities", queries, complete: false };
  }
  const caps = await reader.query({ op: "reader", index: selected.index, file, featureOp: "capabilities" });
  if (caps.status !== "result") throw Error("reader domains not collected");
  const readerDomains = {};
  const search = caps.features?.symbolSearch;
  if (!search || !["result", "queried-empty", "unsupported"].includes(search.status))
    throw Error("symbol search domain not collected");
  if (search.status === "unsupported") {
    if (!search.reason) throw Error("unsupported symbol search needs service evidence");
    readerDomains.symbolSearch = { status: search.status, reason: search.reason };
  } else if (catalogProof) {
    const proven = await catalogProof({
      reader,
      index: selected.index,
      file,
      root,
      capability: search,
      budget,
    });
    for (let at = 0; at < proven.value.pages; at++) tick();
    readerDomains.symbolSearch = proven.value.domain;
  } else {
    const records = [];
    let after = "";
    const cursors = new Set();
    do {
      tick();
      const page = await reader.query({
        op: "reader",
        index: selected.index,
        file,
        featureOp: "symbolSearch",
        prefix: "",
        after,
      });
      if (
        !Array.isArray(page.items) ||
        !["result", "queried-empty", "not-covered"].includes(page.status) ||
        (page.status === "not-covered" &&
          (page.items.length || page.after !== null || search.complete === true))
      )
        throw Error("invalid static symbol catalog domain");
      records.push(...page.items);
      after = page.after;
      if (after != null) {
        if (cursors.has(after)) throw Error("cyclic symbol catalog pagination");
        cursors.add(after);
      }
    } while (after != null);
    readerDomains.symbolSearch = {
      status: search.status,
      count: records.length,
      records: keyOf(records),
      complete: search.complete === true,
      coverage: search.coverage ?? "language-service-symbol-catalog",
    };
  }
  for (const feature of features) {
    const declared = caps.features?.[feature];
    if (!declared || !states.has(declared.status) || ["failed", "not-covered"].includes(declared.status))
      throw Error("reader feature lacks a verified domain: " + feature);
    if (declared.status === "unsupported") {
      if (!declared.reason) throw Error("unsupported reader feature needs service evidence");
      readerDomains[feature] = { status: "unsupported", reason: declared.reason };
      continue;
    }
    const records = [];
    let after = 0;
    const cursors = new Set();
    do {
      tick();
      const page = await reader.query({
        op: "reader",
        index: selected.index,
        file,
        featureOp: "file",
        feature,
        after,
      });
      if (!["result", "queried-empty"].includes(page.status) || !Array.isArray(page.items))
        throw Error("reader domain contains a failed/uncovered query");
      records.push(...page.items);
      after = page.after;
      if (after != null) {
        if (cursors.has(after)) throw Error("cyclic reader pagination");
        cursors.add(after);
      }
    } while (after != null);
    if (records.length !== declared.count)
      throw Error("reader domain count differs from capability metadata");
    const positions = [],
      uncovered = [];
    // A partial domain may record a position whose only service answers named
    // unfrozen targets (depth 0). It stays counted as uncovered, never success.
    for (const record of records) {
      tick();
      if (record.offset !== undefined) {
        assertByteDomain(bytes, record.offset, record.offset, { point: true });
        positions.push(record.offset);
        if (
          record.status === "not-covered" &&
          declared.complete !== true &&
          Array.isArray(record.items) &&
          !record.items.length
        ) {
          uncovered.push(record.offset);
          continue;
        }
        if (record.status && !["result", "queried-empty"].includes(record.status))
          throw Error("reader position query failed or was not collected");
      }
    }
    readerDomains[feature] = {
      status: declared.status,
      count: records.length,
      records: keyOf(records),
      complete: declared.complete === true,
      coverage: declared.coverage ?? "recorded-file-response",
      positions: [...new Set(positions)].sort((a, b) => a - b),
      ...(uncovered.length ? { uncoveredPositions: [...new Set(uncovered)].sort((a, b) => a - b) } : {}),
    };
  }
  return {
    schema: "DeliveredSemanticDomain/1",
    status: "passed-scoped",
    index: index.hash,
    selectedIndex: selected.index.hash,
    project: root.project,
    request: root.request,
    snapshot: root.snapshot,
    file,
    sourceHash: source.hash,
    variant: variant ?? selected.variant ?? "default",
    ranges: scope.ranges,
    hover: { count: positionDomains.length, queries: positionDomains, complete: false },
    navigation,
    reader: readerDomains,
    targetFiles: metadata.size,
    work,
    budget,
    complete: false,
    boundary:
      "Only the enumerated static query domains were verified. This is not whole-file semantic completeness or an upstream differential test.",
  };
}
