import { logicalAddressFile } from "../../src/shared/logical/logical-addresses.mjs";
import { LogicalRangeWriter } from "../logical/storage/logical-range-writer.mjs";
import { LogicalOutputCatalog } from "../logical/storage/logical-output-catalog.mjs";
import { publishContentBatch } from "../content/content-publication-buffer.mjs";
import { sourceCoverageGeometry } from "../source/composition/source-coverage-geometry.mjs";

/** Cross only the two disjoint partitions exposed together in the author
 * picker. Every owned row belongs to one pair, so the runs for all present
 * pairs together are bounded by the size of one source. */
export function inspectionScopeRuns() {
  const lanes = new Map(),
    types = new Map();
  return {
    accept(key, visible) {
      if (key.startsWith("lane:")) lanes.set(key.slice(5), visible);
      if (key.startsWith("type:")) types.set(key.slice(5), visible);
    },
    *entries(count) {
      const lane = new Uint8Array(count);
      for (const [name, rows] of lanes)
        for (let at = 0; at < count; at++) if (rows[at]) lane[at] = Number(name) + 1;
      for (const [type, rows] of types) {
        const byLane = new Map();
        for (let at = 0; at < count; at++) {
          if (!rows[at] || !lane[at]) continue;
          const key = lane[at] - 1;
          if (!byLane.has(key)) byLane.set(key, []);
          const runs = byLane.get(key),
            last = runs.at(-1);
          if (last?.to === at) last.to++;
          else runs.push({ from: at, to: at + 1 });
        }
        for (const [group, runs] of byLane) yield { type, group, runs };
      }
    },
  };
}

async function scopeOutputs(store, signal, produce) {
  const catalog = await LogicalOutputCatalog.open(store, signal),
    pending = new Map(),
    emit = (bytes, hash) => {
      pending.set(hash, bytes);
      return logicalAddressFile(hash);
    },
    drain = async (force = false) => {
      if (!force && pending.size < 128) return;
      await publishContentBatch(store, pending, signal);
      for (const hash of pending.keys()) catalog.include(hash);
      pending.clear();
    };
  try {
    const value = await produce({ emit, drain });
    await drain(true);
    return { ...value, outputs: await catalog.finish() };
  } finally {
    await catalog.dispose();
  }
}

export function inspectionSourceScopes(store, manifest, scopes, signal, onScope) {
  return scopeOutputs(store, signal, async ({ emit, drain }) => {
    const selections = manifest.sourceMembers?.selections,
      count = manifest.layout.count,
      pairs = {},
      uniform = new Map(),
      units = (length, visible) => {
        const key = visible ? length : -length;
        if (uniform.has(key)) return uniform.get(key);
        const writer = new LogicalRangeWriter(emit, { inlineBytes: 1024 });
        if (length <= 32) for (let at = 0; at < length; at++) writer.append(null, Number(visible));
        else {
          let size = 32;
          while (size * 32 < length) size *= 32;
          for (let at = 0; at < length; at += size)
            writer.appendRange(units(Math.min(size, length - at), visible));
        }
        const root = writer.finish();
        uniform.set(key, root);
        return root;
      };
    const empty = selections?.none;
    let none;
    if (empty?.coverageGeometry) none = [empty.root, empty.coverageGeometry.root];
    else {
      const masked = new LogicalRangeWriter(emit);
      masked.appendRange(manifest.geometry, "reading-projection");
      none = [units(count, false), masked.finish()];
    }
    for (const { type, group, runs } of scopes.entries(count)) {
      signal?.throwIfAborted();
      const key = type + ":" + group,
        length = runs.reduce((sum, run) => sum + run.to - run.from, 0),
        existing = [selections["type:" + type], selections["lane:" + group]].find(
          (s) => s.root.extent === length && s.coverageGeometry,
        );
      onScope?.(type, group);
      if (existing) {
        pairs[key] = [existing.root, existing.coverageGeometry.root];
        continue;
      }
      const writer = new LogicalRangeWriter(emit);
      let from = 0;
      for (const run of runs) {
        if (run.from > from) writer.appendRange(units(run.from - from, false));
        writer.appendRange(units(run.to - run.from, true));
        from = run.to;
        await drain();
      }
      if (from < count) writer.appendRange(units(count - from, false));
      const root = writer.finish();
      await drain(true);
      const geometry = await sourceCoverageGeometry({
        store,
        geometry: manifest.geometry,
        coverage: root,
        emit,
        drain,
        signal,
      });
      pairs[key] = [root, geometry.root];
    }
    return { none, pairs };
  });
}

export function joinInspectionScopes(store, sources, signal) {
  return scopeOutputs(store, signal, async ({ emit, drain }) => {
    const keys = new Set(sources.flatMap((s) => Object.keys(s.pairs))),
      pairs = {};
    for (const key of keys) {
      const body = new LogicalRangeWriter(emit),
        geometry = new LogicalRangeWriter(emit);
      for (const source of sources) {
        const [mask, positions] = source.pairs[key] ?? source.none;
        body.appendRange(mask);
        geometry.appendRange(positions);
      }
      pairs[key] = [body.finish(), geometry.finish()];
      await drain();
    }
    return { pairs };
  });
}
