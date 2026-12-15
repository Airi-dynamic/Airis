/** The production normalization boundary: output units and their actual input
 * dependencies. This does not infer language-service reuse; current completed
 * captures already made that decision. A head only selects a possible baseline.
 */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { canonical, keyOf } from "../storage/content-identity.mjs";
import { atomicWrite } from "../storage/storage-access.mjs";
import { restoreInputRecord } from "./inputs/navigation-input-codec.mjs";
import { indexTreeChangedKeys } from "../index/index-tree-diff.mjs";
import { NAV_RELATIONS } from "./navigation-protocol.mjs";

const sections = ["files", "symbols", "guides", "occurrences", "hovers"];
const outputs = ["files", "symbols", "guides"];
const key = (section, id) => canonical([section, id]);
const decode = (value) => value?.rows.map((text) => restoreInputRecord(JSON.parse(text))) ?? [];
const samePrecedence = (before = [], after = []) => {
  const a = new Set(before),
    b = new Set(after);
  return canonical(before.filter((id) => b.has(id))) === canonical(after.filter((id) => a.has(id)));
};
const recipe = (identity, verifier) => ({
  kind: "owned-keyed-body",
  verifier,
  inputs: { identity },
  accept: (value) =>
    value?.schema === "KeyedBody/1" && value.identity === identity && Boolean(value.nodes && value.body),
});

export async function packKeyedBody({ graph, input, keyed, partitions, family, normalize }) {
  const { tree, memo, nodes } = keyed,
    identity = input.identity,
    verifier = partitions.verifier;
  const head = path.join(graph.store.root, "keyed-body-heads", keyOf(family ?? "anonymous") + ".json");
  const work = {
    changedInputKeys: 0,
    affectedFiles: 0,
    affectedSymbols: 0,
    affectedGuides: 0,
    loadedInputKeys: 0,
    baseline: false,
  };
  const saved = await memo.prove({
    ...recipe(identity, verifier),
    run: async () => {
      let base;
      try {
        const pointer = JSON.parse(await readFile(head, "utf8"));
        if (pointer.verifier === verifier) {
          const proof = await memo.lookup(recipe(pointer.identity, verifier));
          if (proof?.key === pointer.proof) base = proof.value;
        }
      } catch (error) {
        if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
      }
      // Input origin order decides ties. A changed order or hover convention is
      // an explicit full normalization boundary, not a partial ordering guess.
      if (
        base &&
        (!samePrecedence(base.nodes.hovers?.order, nodes.hovers?.order) ||
          !samePrecedence(base.nodes.occurrences.order, nodes.occurrences.order) ||
          base.hoverState !== input.manifest.hoverState)
      )
        base = null;
      work.baseline = Boolean(base);
      const changed = {},
        cache = Object.fromEntries(sections.map((section) => [section, new Map()]));
      const get = async (section, ids) => {
        ids = [...ids];
        const missing = ids.filter((id) => !cache[section].has(id));
        if (missing.length) {
          const values = await tree.getMany(nodes[section]?.root ?? null, missing);
          for (const [id, value] of values) cache[section].set(id, value);
          work.loadedInputKeys += missing.length;
        }
        return new Map(ids.map((id) => [id, cache[section].get(id)]));
      };
      for (const section of sections) {
        changed[section] = await indexTreeChangedKeys(
          tree,
          base?.nodes[section]?.root ?? null,
          nodes[section]?.root ?? null,
        );
        work.changedInputKeys += changed[section].length;
      }
      const affected = new Set();
      const changeIds = sections.flatMap((section) => changed[section].map((id) => key(section, id)));
      for (const units of (await tree.getMany(base?.reverse ?? null, changeIds)).values())
        for (const unit of units ?? []) affected.add(unit);
      for (const section of outputs) for (const id of changed[section]) affected.add(key(section, id));
      // New positions have no old reverse edge. Their file and legacy relation
      // owner are intrinsic consumers; deleting a position consults both sides.
      const occurrenceEdits = new Map();
      for (const section of ["occurrences", "hovers"]) {
        const next = await get(section, changed[section]),
          prior = await tree.getMany(base?.nodes[section]?.root ?? null, changed[section]);
        for (const id of changed[section])
          for (const [side, value] of [
            ["before", prior.get(id)],
            ["after", next.get(id)],
          ]) {
            for (const row of decode(value)) {
              affected.add(key("files", row.file));
              if (section === "occurrences" && row.symbol) {
                affected.add(key("symbols", row.symbol));
                const edits = occurrenceEdits.get(row.symbol) ?? new Map();
                const flags = edits.get(id) ?? {};
                flags[side] = true;
                edits.set(id, flags);
                occurrenceEdits.set(row.symbol, edits);
              }
            }
          }
      }
      // Reverse lookup for legacy occurrence-derived relations. Native authoritative
      // relation states are kept exactly; no occurrence is appended to empty RPCs.
      const occurrenceIndexEdits = [],
        oldOccurrences = await tree.getMany(base?.bySymbol ?? null, occurrenceEdits.keys());
      for (const [symbol, edits] of occurrenceEdits) {
        const members = new Set(oldOccurrences.get(symbol) ?? []);
        for (const [id, flags] of edits) flags.after ? members.add(id) : members.delete(id);
        occurrenceIndexEdits.push(members.size ? [symbol, [...members].sort()] : [symbol]);
      }
      const bySymbol = (await tree.apply(base?.bySymbol ?? null, occurrenceIndexEdits)).root;
      const selection = Object.fromEntries(outputs.map((section) => [section, new Set()]));
      const plans = new Map(),
        allDeps = new Set(),
        actualUnits = new Set();
      const own = async (section, id) => decode((await get(section, [id])).get(id))[0];
      const positions = async (section, file) => {
        const prefix = canonical([file]).slice(0, -1) + ",";
        const { entries } = await tree.range(nodes[section]?.root ?? null, {
          gte: prefix,
          lt: prefix + "\uffff",
        });
        for (const [id, value] of entries) cache[section].set(id, value);
        return entries;
      };
      for (const unit of [...affected].sort()) {
        const [section, id] = JSON.parse(unit),
          value = await own(section, id),
          deps = new Set([unit]);
        plans.set(unit, deps);
        if (!value) {
          if (
            section === "files" &&
            ((await positions("occurrences", id)).length || (await positions("hovers", id)).length)
          )
            throw Error("dangling positions in removed source: " + id);
          continue;
        }
        selection[section].add(id);
        actualUnits.add(unit);
        if (section === "files") {
          for (const kind of ["occurrences", "hovers"])
            for (const [position, record] of await positions(kind, id)) {
              deps.add(key(kind, position));
              if (kind === "occurrences")
                for (const row of decode(record))
                  deps.add(key(row.guide === undefined ? "symbols" : "guides", row.guide ?? row.symbol));
            }
        } else if (section === "symbols") {
          const seen = new Set();
          let symbol = value;
          while (symbol) {
            if (seen.has(symbol.id)) throw Error("cyclic shared reference identity");
            seen.add(symbol.id);
            deps.add(key("symbols", symbol.id));
            for (const action of NAV_RELATIONS)
              for (const location of symbol[action] ?? []) deps.add(key("files", location.file));
            const legacy = ["definitions", "references"].filter(
              (action) => !Object.hasOwn(symbol.relationStatus ?? {}, action),
            );
            if (legacy.length) {
              const ids = (await tree.getMany(bySymbol, [symbol.id])).get(symbol.id) ?? [];
              for (const [position, record] of await get("occurrences", ids)) {
                deps.add(key("occurrences", position));
                for (const row of decode(record)) deps.add(key("files", row.file));
              }
            }
            if (!symbol.referenceSymbol) break;
            symbol = await own("symbols", symbol.referenceSymbol);
            if (!symbol) throw Error("dangling shared reference identity");
          }
        } else if (value.implementation) deps.add(key("files", value.implementation.file));
        for (const dep of deps) allDeps.add(dep);
      }
      // Positions brought in by a legacy relation need the same membership checks
      // as file-owned positions, even if the file's display is unchanged.
      for (const dep of [...allDeps]) {
        const [section, id] = JSON.parse(dep);
        if (section === "occurrences")
          for (const row of decode((await get(section, [id])).get(id))) {
            allDeps.add(key(row.guide === undefined ? "symbols" : "guides", row.guide ?? row.symbol));
            allDeps.add(key("files", row.file));
          }
      }
      const wanted = Object.fromEntries(sections.map((section) => [section, new Set()]));
      for (const dep of allDeps) {
        const [section, id] = JSON.parse(dep);
        wanted[section].add(id);
      }
      for (const section of sections) await get(section, wanted[section]);
      const facts = {
        files: {},
        symbols: [],
        guides: [],
        occurrences: [],
        membership: { symbols: [], guides: [] },
        selection,
      };
      if (input.manifest.hoverState === "array") facts.hovers = [];
      const symbolInputs = new Set();
      for (const unit of actualUnits)
        if (JSON.parse(unit)[0] === "symbols")
          for (const dep of plans.get(unit)) {
            const [section, id] = JSON.parse(dep);
            if (section === "symbols") symbolInputs.add(id);
          }
      for (const section of sections) {
        const entries = [...wanted[section]].map((id) => [id, cache[section].get(id)]);
        if (["symbols", "guides", "files"].includes(section))
          for (const [id, value] of entries) {
            if (!value) throw Error("dangling normalization dependency: " + key(section, id));
            const rows = decode(value);
            if (rows.length !== 1) throw Error("duplicate keyed normalization identity");
            const row = rows[0];
            if (section === "files") {
              if (row[0] !== id) throw Error("keyed source identity differs");
              facts.files[id] = row[1];
            } else {
              if (row.id !== id) throw Error("keyed semantic identity differs");
              facts.membership[section].push(id);
              if (section === "symbols" ? symbolInputs.has(id) : selection.guides.has(id))
                facts[section].push(row);
            }
          }
        else {
          const order = new Map(nodes[section]?.order.map((id, i) => [id, i]));
          const rows = entries.flatMap(([, value]) =>
            decode(value).map((row, i) => ({ row, origin: value.origins[i] })),
          );
          rows.sort((a, b) => order.get(a.origin[0]) - order.get(b.origin[0]) || a.origin[1] - b.origin[1]);
          if (facts[section]) facts[section] = rows.map((entry) => entry.row);
        }
      }
      const partial = await normalize(facts),
        body = {};
      for (const section of outputs) {
        const entries = [],
          pending = [partial[section]];
        while (pending.length) {
          const value = await graph.read(pending.pop());
          if (value.entries) entries.push(...value.entries);
          else pending.push(...Object.values(value.children));
        }
        const changes = entries.map(([key, value]) => ({ op: "set", key, value }));
        for (const unit of affected) {
          const [kind, id] = JSON.parse(unit);
          if (kind === section && !selection[section].has(id)) changes.push({ op: "delete", key: id });
        }
        body[section] = base
          ? await graph.updateTable(base.body[section], changes, {
              resources: section === "symbols" ? "symbol-records" : true,
            })
          : partial[section];
        work["affected" + section[0].toUpperCase() + section.slice(1)] = changes.length;
      }
      const priorPlans = await tree.getMany(base?.forward ?? null, affected),
        reverseEdits = new Map(),
        forwardEdits = [];
      for (const unit of affected) {
        const before = priorPlans.get(unit) ?? [],
          after = actualUnits.has(unit) ? [...plans.get(unit)].sort() : [];
        for (const dep of new Set([...before, ...after])) {
          const values = reverseEdits.get(dep) ?? new Map();
          values.set(unit, after.includes(dep));
          reverseEdits.set(dep, values);
        }
        forwardEdits.push(after.length ? [unit, after] : [unit]);
      }
      const oldReverse = await tree.getMany(base?.reverse ?? null, reverseEdits.keys()),
        changes = [];
      for (const [dep, edits] of reverseEdits) {
        const units = new Set(oldReverse.get(dep) ?? []);
        for (const [unit, present] of edits) present ? units.add(unit) : units.delete(unit);
        changes.push(units.size ? [dep, [...units].sort()] : [dep]);
      }
      const forward = (await tree.apply(base?.forward ?? null, forwardEdits)).root,
        reverse = (await tree.apply(base?.reverse ?? null, changes)).root;
      return {
        schema: "KeyedBody/1",
        identity,
        nodes,
        hoverState: input.manifest.hoverState,
        body,
        forward,
        reverse,
        bySymbol,
      };
    },
  });
  await atomicWrite(head, canonical({ identity, verifier, proof: saved.key }));
  graph.counters.keyedNormalization = { ...work, status: saved.status };
  return saved.value.body;
}
