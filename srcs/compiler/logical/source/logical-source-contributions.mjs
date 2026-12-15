import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { documentOriginOf } from "../../document/input/document-origin.mjs";
import {
  hasNativeSemanticContributions,
  semanticContributions,
} from "../../semantic/article/semantic-contributions.mjs";
import { prepareSemanticBlock } from "../../semantic/blocks/semantic-block-preparation.mjs";
import { readSemanticPageUnit } from "../../semantic/article/semantic-page-unit.mjs";
import { UnitDeliveryReader, nativeUnitDelivery } from "../../article/units/unit-delivery-reader.mjs";
import { prepareLiteralWebUnit } from "../../article/units/literal-web-unit.mjs";
import { articleUnitFacts } from "../../article/article-facts.mjs";
import { paletteOf } from "../../article/units/web-fragment.mjs";
import { reserveCodePaletteRule } from "../../../render/code/code-palette.mjs";
import { searchOccurrenceScope } from "../../article/search/article-search-input.mjs";
import { searchWebUnit } from "../../article/search/web-search-unit.mjs";
import { htmlSearchAdapter } from "../../../scripts/search/search-html-adapter.mjs";
import { consumeBoundedIO } from "../../execution/resources/bounded-io.mjs";
import { closedContributionInput } from "../../article/catalog/closed-contribution-input.mjs";

const sources = new WeakMap();
import { logicalSourceBoundary } from "./logical-source-boundary.mjs";
export { logicalSourceBoundary } from "./logical-source-boundary.mjs";

/** Operation-owned records for native source contributions. Live frontends
 * own source/syntax trees; article consumers reuse their native contribution roots.
 * Neither path builds a prepared tree of all decoded units. Only a bounded
 * preparation window awaits disk handoff; wire flags never reopen this lease. */
export function withLogicalSourceContributions(compiled, options, operation) {
  const document = compiled.semanticDocument;
  return withContributions(document, documentOriginOf(compiled, document), options, operation);
}

async function withContributions(
  document,
  origin,
  {
    store,
    analysisKey,
    preparedBlocks,
    maxBytes = 4 * 2 ** 20,
    signal,
    onWork,
    placeContribution,
    contributionProducts,
  },
  operation,
) {
  if (!hasNativeSemanticContributions(document)) throw logicalSourceBoundary();
  const contributions = () => semanticContributions(document);
  signal?.throwIfAborted();
  await mkdir(store.root, { recursive: true });
  const directory = await mkdtemp(path.join(store.root, "logical-source-contributions-")),
    reader = new UnitDeliveryReader(store, { maxBytes }),
    palette = new Map(),
    lease = Object.freeze({});
  let database;
  try {
    database = new DatabaseSync(path.join(directory, "source.sqlite"));
    database.exec(
      "PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-4096; CREATE TABLE parts(ordinal INTEGER PRIMARY KEY,value TEXT NOT NULL,placement TEXT); CREATE TABLE reservations(identity TEXT PRIMARY KEY) WITHOUT ROWID; CREATE TABLE occurrences(identity TEXT PRIMARY KEY,count INTEGER NOT NULL) WITHOUT ROWID; BEGIN",
    );
    await contributionProducts?.initialize?.(database);
    const insert = database.prepare("INSERT INTO parts VALUES(?,?,?)"),
      reserve = database.prepare("INSERT OR IGNORE INTO reservations VALUES(?)"),
      occurrence = database.prepare(
        "INSERT INTO occurrences VALUES(?,1) ON CONFLICT(identity) DO UPDATE SET count=count+1 RETURNING count",
      );
    // This union contains code palette configuration, not per-occurrence
    // models. Preserve the same conflict handling as ordinary article assembly.
    for await (const { part } of contributions())
      for (const rule of part.kind === "literal" ? paletteOf(part.text) : part.palette)
        reserveCodePaletteRule(palette, rule);
    const paletteEntries = [...palette],
      evidence = { contexts: 0, errors: false, code: false, diagram: false };
    let count = 0,
      blocks = 0,
      preparedReused = 0;
    const prepare = async ({ ordinal, part, content, occurrence: identity, exportOccurrence }) => {
      signal?.throwIfAborted();
      const input = contributionProducts
        ? closedContributionInput(part, analysisKey, placeContribution?.identity)
        : undefined;
      const retained = exportOccurrence && (await contributionProducts?.preparation(exportOccurrence, input));
      if (retained) {
        preparedReused++;
        return {
          ordinal,
          row: {
            ...retained.row,
            block: {
              ...retained.row.block,
              input: retained.row.block.body === part.body ? part.input : placeContribution.input(part),
              sourcePosition: part.sourcePosition,
            },
            exportOccurrence,
            input,
          },
          facts: retained.facts,
        };
      }
      if (placeContribution) part = await placeContribution(part, signal);
      const rules = part.kind === "literal" ? paletteOf(part.text) : part.palette;
      let row, facts;
      if (part.kind === "literal") {
        const unit = prepareLiteralWebUnit(part, palette);
        facts = articleUnitFacts(unit);
        row = {
          kind: "literal",
          html: unit.html,
          occurrence: identity,
          sourceOccurrences: unit.sourceOccurrences,
        };
      } else {
        const ready = preparedBlocks?.get(part.body, content, ordinal),
          reused = ready?.analysisKey === analysisKey,
          reference = reused
            ? ready
            : await prepareSemanticBlock({
                block: part,
                palette: paletteEntries,
                analysisKey,
                cacheRoot: store.root,
                signal,
              }),
          unit = await readSemanticPageUnit(part, reference, {
            store,
            deliveryReader: reader,
            cacheRoot: store.root,
            analysisKey,
            palette: paletteEntries,
            purpose: "search",
            signal,
          });
        if (!identity || !nativeUnitDelivery(unit.value, unit.delivery)) throw logicalSourceBoundary();
        if (reused) preparedReused++;
        facts = articleUnitFacts(unit);
        const root = unit.value.root;
        row = {
          kind: "unit",
          reference: unit.reference,
          block: part,
          palette: rules,
          occurrence: identity,
          htmlUnits: unit.htmlUnits,
          header: {
            nodeName: root.nodeName,
            tagName: root.tagName,
            namespaceURI: root.namespaceURI,
            attrs: root.attrs,
            ...(/^h[1-6]$/u.test(root.tagName)
              ? {
                  compiledHeadingText:
                    root.compiledHeadingText ??
                    htmlSearchAdapter.heading(searchWebUnit(unit.value, { proof: unit.delivery })),
                }
              : {}),
          },
          headings: unit.value.events.filter((event) => event.kind === "heading"),
          ...(contributionProducts
            ? {
                exportOccurrence,
                input,
                shards: unit.delivery.parts.filter((part) => part.kind === "shard").length,
              }
            : {}),
        };
      }
      return { ordinal, row, facts };
    };
    const consume = ({ ordinal, row, facts }) => {
      signal?.throwIfAborted();
      if (row.kind === "unit") {
        const local = Number(occurrence.get(JSON.stringify(row.occurrence)).count) - 1;
        row.scope = searchOccurrenceScope(row.occurrence, local);
        if (contributionProducts) {
          const block = Object.fromEntries(
            ["kind", "version", "body", "utf8Bytes", "utf16Length", "palette"]
              .filter((key) => row.block[key] !== undefined)
              .map((key) => [key, row.block[key]]),
          );
          const { cacheReused: _reuse, ...reference } = row.reference;
          row.prepared = { row: { ...row, block, reference }, facts };
        }
        blocks++;
      }
      if (!facts.compatible) throw logicalSourceBoundary();
      for (const id of facts.collisionIds) reserve.run(JSON.stringify(id));
      evidence.contexts += facts.evidence.contexts;
      for (const name of ["errors", "code", "diagram"]) evidence[name] ||= facts.evidence[name];
      insert.run(
        ordinal,
        JSON.stringify(row),
        row.kind === "unit"
          ? JSON.stringify({
              reference: row.reference,
              block: row.block,
              palette: row.palette,
              occurrence: row.occurrence,
              scope: row.scope,
              exportOccurrence: row.exportOccurrence,
              input: row.input,
              prepared: row.prepared,
            })
          : null,
      );
      onWork?.({ logicalSourceContributionsStaged: ++count, logicalSourceBlocksStaged: blocks });
    };
    let batch = [],
      inputBytes = 0,
      peakPending = 0,
      peakInputBytes = 0;
    const drain = async () => {
      const result = await consumeBoundedIO(batch, 8, prepare, consume, { signal });
      peakPending = Math.max(peakPending, result.peakPending);
      peakInputBytes = Math.max(peakInputBytes, inputBytes);
      batch = [];
      inputBytes = 0;
    };
    const exportOccurrences = new Map();
    for await (const contribution of contributions()) {
      const part = contribution.part,
        bytes = part.kind === "literal" ? Buffer.byteLength(part.text) : part.utf8Bytes;
      // Charge original input bytes, not an estimate of decoded heap use. An
      // individually larger legal contribution runs alone; it is never cut or
      // rejected to satisfy this scheduling window.
      if (batch.length && (batch.length === 8 || inputBytes + bytes > maxBytes)) await drain();
      const local = exportOccurrences.get(contribution.occurrence) ?? 0;
      if (part.kind === "block") exportOccurrences.set(contribution.occurrence, local + 1);
      batch.push({
        ...contribution,
        exportOccurrence:
          part.kind === "block" && typeof contribution.occurrence === "string"
            ? searchOccurrenceScope(contribution.occurrence, local)
            : null,
      });
      inputBytes += bytes;
    }
    if (batch.length) await drain();
    onWork?.({
      logicalSourcePreparedReferencesReused: preparedReused,
      logicalSourcePreparationPeakPending: peakPending,
      logicalSourcePreparationPeakInputBytes: peakInputBytes,
    });
    database.exec("COMMIT");
    reader.clear();
    const read = database.prepare("SELECT value FROM parts WHERE ordinal=?"),
      placement = database.prepare("SELECT placement FROM parts WHERE ordinal=?"),
      reserved = database.prepare("SELECT 1 FROM reservations WHERE identity=?"),
      capture = {
        origin,
        document,
        database,
        count,
        evidence: Object.freeze(evidence),
        palette,
        reservations: { has: (id) => Boolean(reserved.get(JSON.stringify(id))) },
        at(ordinal) {
          signal?.throwIfAborted();
          const row = read.get(ordinal);
          return row ? JSON.parse(row.value) : null;
        },
        placement(ordinal) {
          signal?.throwIfAborted();
          const row = placement.get(ordinal);
          return row?.placement ? JSON.parse(row.placement) : null;
        },
        *collisionIds() {
          for (const row of database
            .prepare("SELECT identity FROM reservations ORDER BY identity")
            .iterate()) {
            signal?.throwIfAborted();
            yield JSON.parse(row.identity);
          }
        },
        *parts() {
          for (const row of database.prepare("SELECT ordinal,value FROM parts ORDER BY ordinal").iterate()) {
            signal?.throwIfAborted();
            yield { ordinal: row.ordinal, ...JSON.parse(row.value) };
          }
        },
      };
    sources.set(lease, capture);
    return await operation(lease);
  } finally {
    sources.delete(lease);
    reader.clear();
    try {
      database?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

export function logicalSourceContributions(lease) {
  const value = sources.get(lease);
  if (!value) throw logicalSourceBoundary();
  return value;
}
