import { gunzipSync } from "node:zlib";
import {
  readStoredLogicalRange,
  storeLogicalRangeEntries,
} from "../../logical/storage/logical-range-store.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";

/** Stable row content and the page's shared placement use the same native
 * descriptors. Only the active row frontier is resident; completed shared
 * records and reuse receipts live in the physical operation's existing spool. */
export async function readingPlacement({ store, database, previous, completed, signal }) {
  database.exec(
    "CREATE TEMP TABLE reading_shared_old(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID; " +
      "CREATE TEMP TABLE reading_shared_current(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID",
  );
  if (previous?.sharedEntries) {
    const put = database.prepare("INSERT INTO reading_shared_old VALUES(?,?)");
    for await (const {
      value: [key, value],
    } of logicalRangeRows(previous.sharedEntries, (ref) => readStoredLogicalRange(store, ref, signal), {
      signal,
    }))
      put.run(key, JSON.stringify(value));
  }
  const put = database.prepare(
      "INSERT INTO reading_shared_current VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=" +
        "CASE WHEN json_type(excluded.value,'$.recipe') IS NULL AND json_type(reading_shared_current.value,'$.recipe') IS NOT NULL " +
        "THEN json_set(excluded.value,'$.recipe',json_extract(reading_shared_current.value,'$.recipe')) ELSE excluded.value END",
    ),
    retain = database.prepare(
      "INSERT OR IGNORE INTO reading_shared_current SELECT key,value FROM reading_shared_old WHERE key=?",
    ),
    oldValue = database.prepare("SELECT value FROM reading_shared_old WHERE key=?"),
    currentValue = database.prepare("SELECT value FROM reading_shared_current WHERE key=?"),
    placement = database.prepare("SELECT ordinal FROM scope_placements WHERE document=?"),
    putPosition = database.prepare(
      "INSERT INTO scope_placements VALUES(?,?) ON CONFLICT(document) DO UPDATE SET ordinal=excluded.ordinal WHERE ordinal<>excluded.ordinal",
    );
  if (completed) {
    for await (const {
      value: [key, value],
    } of logicalRangeRows(completed.sharedEntries, (ref) => readStoredLogicalRange(store, ref, signal), {
      signal,
    }))
      put.run(key, JSON.stringify(value));
    for await (const {
      value: [key, ordinal],
    } of logicalRangeRows(completed.placementValues, (ref) => readStoredLogicalRange(store, ref, signal), {
      signal,
    }))
      putPosition.run(key, ordinal);
  }
  let frontier = new Map(),
    scope,
    positionKeys = new Set();
  const position = (name, ordinal) => {
    positionKeys.add(name);
    putPosition.run(name, ordinal);
  };
  return {
    reusable: Boolean(previous?.sharedEntries),
    shared(key) {
      const row = currentValue.get(key);
      if (!row) throw Error("Reading leaf has an undeclared native shell");
      return JSON.parse(row.value);
    },
    ordinal(name) {
      const row = placement.get(name);
      if (!row) throw Error("Reading leaf is missing its native position");
      return row.ordinal;
    },
    retain(keys) {
      for (const key of keys) retain.run(key);
    },
    beginSegment() {
      positionKeys = new Set();
    },
    positions() {
      return [...positionKeys];
    },
    async restorePositions(keys, resolve) {
      for (const name of keys) {
        positionKeys.add(name);
        if (placement.get(name)) continue;
        const flow = name.startsWith("flow-node:");
        position(name, await resolve(name.slice(flow ? 10 : 11), flow ? "flow" : "shard"));
      }
    },
    async split(row, unit, group) {
      if (scope?.document !== group?.document) {
        scope = undefined;
        if (group?.document) {
          const bytes = await store.get(group.document);
          if (!bytes) throw Error("Reading scope manifest is unavailable");
          const local = JSON.parse(gunzipSync(unwrapPayload(bytes))),
            at = placement.get(group.document)?.ordinal,
            flowFrom = placement.get("flow:" + group.document)?.ordinal;
          if (at !== undefined)
            scope = {
              document: group.document,
              from: at,
              count: local.content.count,
              flowFrom,
              flowCount: local.flow.count,
            };
        }
      }
      const entries = new Map(unit.nodes.map((entry) => [entry.node.key, entry])),
        reserved = new Set(unit.shells.map(({ key }) => key)),
        nodes = [],
        shared = [],
        next = new Map(),
        local = (entry) =>
          entry.node.parent !== null &&
          entry.offset >= 0 &&
          entry.offset + entry.node.span.count <= row.extent,
        placed = (entry) => {
          if (entry.node.type !== "shard") return { node: entry.node };
          const { shard: ordinal, ...node } = entry.node;
          return {
            node,
            shard:
              scope && ordinal >= scope.from && ordinal < scope.from + scope.count
                ? { scope: scope.document, ordinal: ordinal - scope.from }
                : { key: node.key },
          };
        };
      for (const entry of unit.nodes) {
        const binding = placed(entry);
        if (binding.shard?.key) position("shard-node:" + binding.shard.key, entry.node.shard);
        if (local(entry)) {
          nodes.push({ ...entry, ...binding });
          continue;
        }
        shared.push({
          key: entry.node.key,
          ...(entry.shell ? { shell: true } : {}),
          ...(entry.recipe ? { recipe: true } : {}),
          ...(reserved.has(entry.node.key) ? { reserve: true } : {}),
        });
        let anchor = entry.node.parent === null ? undefined : entries.get(entry.node.parent);
        // A recipe already owns its descendants. Its auxiliary shard descriptor
        // anchors to that explicitly supplied recipe root, without reopening the
        // omitted native parents in the browser.
        if (!anchor && entry.node.parent !== null)
          anchor = unit.nodes.find(
            (candidate) =>
              candidate !== entry &&
              candidate.recipe &&
              candidate.offset <= entry.offset &&
              candidate.offset + candidate.node.span.count >= entry.offset + entry.node.span.count,
          );
        if (!anchor && entry.node.parent !== null)
          throw Error("Shared reading node has no explicit placement anchor");
        const localPlacement =
            scope &&
            Number.isSafeInteger(scope.flowFrom) &&
            anchor &&
            row.start + anchor.offset >= scope.flowFrom &&
            row.start + anchor.offset + anchor.node.span.count <= scope.flowFrom + scope.flowCount &&
            row.start + entry.offset >= scope.flowFrom &&
            row.start + entry.offset + entry.node.span.count <= scope.flowFrom + scope.flowCount,
          flowKey = entry.node.parent !== null && !localPlacement ? entry.node.key : undefined,
          value = {
            ...binding,
            ...(entry.attributes ? { attributes: entry.attributes } : {}),
            ...(entry.recipe ? { recipe: entry.recipe } : {}),
            ...(entry.edges ? { edges: entry.edges } : {}),
            anchor: anchor?.node.key ?? null,
            offset: flowKey ? 0 : anchor ? entry.offset - anchor.offset : row.start + entry.offset,
            ...(flowKey ? { flowKey } : {}),
          },
          prior = frontier.get(entry.node.key);
        if (flowKey) position("flow-node:" + flowKey, row.start + entry.offset);
        // Native descriptors and their fields are immutable; identical open
        // ancestors need neither repeated serialization nor SQLite writes.
        if (
          !prior ||
          prior.node !== entry.node ||
          prior.value.anchor !== value.anchor ||
          prior.value.offset !== value.offset ||
          prior.value.flowKey !== value.flowKey ||
          prior.value.recipe?.digest !== value.recipe?.digest
        ) {
          if (!value.recipe) {
            const old = prior?.value ?? JSON.parse(oldValue.get(entry.node.key)?.value ?? "null");
            if (old?.recipe && JSON.stringify(old.node) === JSON.stringify(value.node))
              value.recipe = old.recipe;
          }
          put.run(entry.node.key, JSON.stringify(value));
        }
        next.set(entry.node.key, { node: entry.node, value });
      }
      frontier = next;
      return {
        version: 2,
        ordinary: unit.ordinary,
        extent: unit.extent,
        nodes,
        ranges: unit.ranges.filter((range) => range.from >= 0 && range.to <= row.extent),
        shells: unit.shells.filter((shell) => !shared.some((entry) => entry.key === shell.key)),
        shared,
        ...(unit.members ? { members: unit.members } : {}),
      };
    },
    async finish() {
      const entries = () =>
        (function* () {
          for (const row of database
            .prepare("SELECT key,value FROM reading_shared_current ORDER BY key")
            .iterate())
            yield [row.key, JSON.parse(row.value)];
        })();
      return {
        sharedEntries: await storeLogicalRangeEntries(store, entries(), signal),
        placementValues: await storeLogicalRangeEntries(
          store,
          (function* () {
            for (const row of database
              .prepare(
                "SELECT document,ordinal FROM scope_placements WHERE document LIKE 'flow-node:%' OR document LIKE 'shard-node:%' ORDER BY document",
              )
              .iterate())
              yield [row.document, row.ordinal];
          })(),
          signal,
        ),
      };
    },
  };
}
