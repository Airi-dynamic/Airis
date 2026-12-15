import type { LogicalOutlineMap, OutlineMapRow } from "../logical/map/logical-outline-map";
import { LogicalRangeCache, type LogicalRange } from "../logical/logical-range";
import { nativeMinimapRange } from "./capture/minimap-native-range";
import {
  projectMinimapGeometry,
  preparedMinimapProjection,
  prepareMinimapProjection,
} from "./minimap-logical-overview";
import { readLogicalStatePage } from "../logical/state/logical-state-store";
import { yieldReaderTask } from "../virtual/cooperative-yield";

type Coordinate = { ordinal: number };
type Projection = Awaited<ReturnType<typeof prepareMinimapProjection>>;
type Band = { geometry: string; revision: number; from: number; to: number };

/** A sidebar uses the directory's own logical coordinates and transactions.
 * The map retains one comparison frontier and a finite native mirror window. */
export function logicalSidebarMinimap(
  source: LogicalOutlineMap,
  signal: AbortSignal,
  invalidate: () => void,
) {
  const cache = new LogicalRangeCache();
  const trace = new URL(location.href).searchParams.has("reader-timing");
  let diagnostic = "";
  const report = (value: object) => {
    if (!trace) return;
    const text = JSON.stringify(value);
    if (text !== diagnostic) {
      diagnostic = text;
      console.debug("[map sidebar]", text);
    }
  };
  let selected: any,
    native: LogicalRange<Coordinate> | undefined,
    adopted = false,
    adoptedRevision = -1,
    adopting: AbortController | undefined,
    pending: AbortController | undefined,
    request: AbortController | undefined,
    loaded: Band | undefined,
    reading: Band | undefined,
    rowVersion: Pick<Band, "geometry" | "revision"> | undefined,
    rows = new Map<string, OutlineMapRow>(),
    overlay = new Map<string, OutlineMapRow>(),
    dynamicRows: { key: string; rows: (OutlineMapRow | null)[] } | undefined,
    prepared: { key: string; value: any } | undefined,
    wanted = "",
    current = source.snapshot();
  const covers = (band: Band | undefined, from: number, to: number) =>
    band?.geometry === current.geometry &&
    band.revision === current.revision &&
    band.from <= from &&
    band.to >= to;
  const rowsCurrent = () =>
    rowVersion?.geometry === current.geometry && rowVersion.revision === current.revision;
  const band = (from: number, to: number): [number, number] => {
    // The runtime already chooses the native preparation window. A directory
    // camera can cover distant rows without an exact prebuilt profile; clipping
    // that request to the scroller's nearby band leaves the rest of its map empty.
    return [Math.max(0, from), Math.min(current.total, to)];
  };
  const read = (from: number, to: number) => {
    if (covers(loaded, from, to) || covers(reading, from, to)) return;
    request?.abort();
    const task = new AbortController(),
      lifetime = AbortSignal.any([signal, task.signal]),
      next = { geometry: current.geometry, revision: current.revision, from, to };
    request = task;
    reading = next;
    loaded = undefined;
    void (async () => {
      // Keep completed rows still inside this camera, without accumulating the
      // earlier cameras of a continuous drag. A partial band remains unready.
      const values = new Map(
        rowsCurrent() ? [...rows].filter(([, row]) => row.top < to && row.top + row.height > from) : [],
      );
      const valid = () => {
        const snapshot = source.snapshot();
        return request === task && snapshot.geometry === next.geometry && snapshot.revision === next.revision;
      };
      let count = 0;
      for await (const row of source.range(from, to, lifetime)) {
        values.set(row.id, row);
        if (++count === 64) {
          lifetime.throwIfAborted();
          if (!valid()) return;
          rows = new Map(values);
          rowVersion = next;
          invalidate();
          count = 0;
          // Let the existing native batch consumer install these rows while
          // the source continues preparing the remainder of the camera.
          await yieldReaderTask();
        }
      }
      lifetime.throwIfAborted();
      if (!valid()) return;
      rows = values;
      rowVersion = next;
      loaded = next;
      invalidate();
    })()
      .catch((error) => {
        if (!lifetime.aborted) console.error("侧栏地图范围未完成", error);
      })
      .finally(() => {
        if (request === task) {
          request = undefined;
          reading = undefined;
        }
      });
  };
  signal.addEventListener(
    "abort",
    () => {
      adopting?.abort();
      pending?.abort();
      request?.abort();
      cache.clear();
      rows.clear();
      overlay.clear();
    },
    { once: true },
  );
  const compose = (projection: Projection, nativeRows: Map<string, OutlineMapRow>) => {
    const holes = [];
    for (const row of nativeRows.values()) holes.push({ from: row.top - 2, to: row.top + row.height + 2 });
    holes.sort((a, b) => a.from - b.from);
    const segments = [];
    for (const segment of projection.segments) {
      let start = segment.from;
      for (const hole of holes) {
        if (hole.to <= start || hole.from >= segment.to) continue;
        if (hole.from > start)
          segments.push({
            from: start,
            to: hole.from,
            sourceFrom: segment.sourceFrom + start - segment.from,
          });
        start = Math.max(start, hole.to);
      }
      if (start < segment.to)
        segments.push({ from: start, to: segment.to, sourceFrom: segment.sourceFrom + start - segment.from });
    }
    return {
      rows: nativeRows,
      value: { ...selected, total: current.total, segments, native: [...nativeRows.keys()] },
    };
  };
  const decorate = async (
    projection: Projection,
    dynamic: string[],
    from: number,
    to: number,
    lifetime: AbortSignal,
  ) => {
    const nativeRows = new Map<string, OutlineMapRow>(),
      dynamicKey = JSON.stringify([current.geometry, dynamic]);
    for (const hole of projection.holes)
      for await (const row of source.range(hole.from, hole.to, lifetime)) nativeRows.set(row.id, row);
    const locations =
      dynamicRows?.key === dynamicKey
        ? dynamicRows.rows
        : await (async () => {
            const rows = [];
            // Warm only the sparse active path's text. The ordinary synchronous
            // row presenter can then cover a first zoom into that decoration,
            // without retaining detached DOM or waiting for another IO frame.
            for (const id of dynamic) {
              const row = await source.locate(id, lifetime);
              await row?.warm(lifetime);
              rows.push(row);
            }
            return rows;
          })();
    lifetime.throwIfAborted();
    dynamicRows = { key: dynamicKey, rows: locations };
    for (const row of locations)
      if (row && row.top - 2 < to && row.top + row.height + 2 > from) nativeRows.set(row.id, row);
    return compose(projection, nativeRows);
  };
  return {
    snapshot(candidate: any) {
      const previousRevision = current.revision;
      current = source.snapshot();
      if (adopted && adoptedRevision !== current.revision) adopted = false;
      if (candidate !== selected || previousRevision !== current.revision) {
        adopting?.abort();
        pending?.abort();
        request?.abort();
        loaded = reading = undefined;
        rows.clear();
        rowVersion = undefined;
        dynamicRows = undefined;
        selected = candidate?.logicalOutline === current.generation ? candidate : null;
        native = selected?.geometry
          ? nativeMinimapRange<Coordinate>(selected.geometry, { cache, localPage: readLogicalStatePage })
          : undefined;
        adopted = false;
        prepared = undefined;
        wanted = "";
        overlay.clear();
      }
      if (native && !adopted && !adopting && current.baseline) {
        const task = new AbortController(),
          lifetime = AbortSignal.any([signal, task.signal]),
          directory = native;
        adopting = task;
        void source
          .adopt(directory, lifetime)
          .then(() => {
            lifetime.throwIfAborted();
            adopted = true;
            adoptedRevision = source.snapshot().revision;
            invalidate();
          })
          .catch((error) => {
            if (!lifetime.aborted && error?.name !== "AbortError")
              console.error("侧栏地图几何采用失败", error);
          })
          .finally(() => {
            if (adopting === task) adopting = undefined;
          });
      }
      report({
        candidate: Boolean(candidate),
        selected: Boolean(selected),
        baseline: current.baseline,
        adopted,
        geometry: current.geometry,
        total: current.total,
      });
      return current;
    },
    overview(from: number, to: number, dynamic: string[]) {
      if (!selected || !native || !adopted || !current.baseline) return null;
      const key = JSON.stringify([current.geometry, from, to, dynamic]);
      if (prepared?.key === key) return prepared.value;
      if (wanted === key) return null;
      pending?.abort();
      const task = new AbortController(),
        lifetime = AbortSignal.any([signal, task.signal]),
        directory = source.geometry(),
        traversal = () => projectMinimapGeometry(directory, native!, from, to, lifetime),
        ready = preparedMinimapProjection(traversal()),
        profile = selected;
      const dynamicKey = JSON.stringify([current.geometry, dynamic]);
      if (ready && !ready.holes.length && dynamicRows?.key !== dynamicKey) {
        const locations = dynamic.map((id) => source.locateReady(id));
        if (locations.every((row): row is OutlineMapRow | null => row !== undefined))
          dynamicRows = { key: dynamicKey, rows: locations };
      }
      if (ready && !ready.holes.length && dynamicRows?.key === dynamicKey) {
        const value = compose(
          ready,
          new Map(
            dynamicRows.rows
              .filter((row): row is OutlineMapRow =>
                Boolean(row && row.top - 2 < to && row.top + row.height + 2 > from),
              )
              .map((row) => [row.id, row]),
          ),
        );
        overlay = value.rows;
        prepared = { key, value: value.value };
        return value.value;
      }
      pending = task;
      wanted = key;
      void (async () => {
        const projection = ready ?? (await prepareMinimapProjection(traversal(), lifetime)),
          value = await decorate(projection, dynamic, from, to, lifetime);
        lifetime.throwIfAborted();
        if (profile !== selected || source.snapshot().geometry !== directory.root.digest) return;
        overlay = value.rows;
        prepared = { key, value: value.value };
        invalidate();
      })()
        .catch((error) => {
          if (!lifetime.aborted) console.error("侧栏地图画面未完成", error);
        })
        .finally(() => {
          if (pending === task) {
            pending = undefined;
            wanted = "";
          }
        });
      return null;
    },
    range(from: number, to: number, required?: ReadonlySet<string>) {
      if (required && [...required].every((id) => overlay.has(id) || (rowsCurrent() && rows.has(id))))
        return [...required].map((id) => overlay.get(id) ?? rows.get(id)!);
      [from, to] = band(from, to);
      read(from, to);
      return [...rows.values()].filter((row) => row.top < to && row.top + row.height > from);
    },
    ready(from: number, to: number, required?: ReadonlySet<string>) {
      if (required) return [...required].every((id) => overlay.has(id) || (rowsCurrent() && rows.has(id)));
      [from, to] = band(from, to);
      read(from, to);
      return covers(loaded, from, to);
    },
    position: (id: string) => overlay.get(id) ?? rows.get(id),
    measure(values: { id: string; height: number }[], lifetime: AbortSignal) {
      return source.measure(
        values.flatMap(({ id, height }) => {
          const row = overlay.get(id) ?? rows.get(id);
          return row ? [{ ordinal: row.ordinal, height }] : [];
        }),
        lifetime,
      );
    },
    navigate: (position: number, lifetime: AbortSignal) => source.navigate(position, lifetime),
  };
}
