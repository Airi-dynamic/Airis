import { navigationSourceWindow, SOURCE_WINDOW } from "./navigation-source-window.mjs";
import { sourceLocationPreview } from "../../src/shared/source/source-location-preview.mjs";
import { createSourceWindowPositions } from "../../src/shared/source/source-window-positions.mjs";
import { compilerResources } from "../execution/execution-access.mjs";
import { ResidentCacheBudget } from "../storage/cache/resident-cache-budget.mjs";

/** Relation inputs have already been hashed and admitted, including source
 * dependencies outside a keyed update. Seek directly in those same bytes.
 * Keep one small cursor per visited 32 KiB window, with decoded text and
 * lookup tables charged separately to the compiler's resident budget. */
export function createNavigationLocationDisplay(graph, files, sourceBytes) {
  const residency = new ResidentCacheBudget(Math.floor(compilerResources().memoryBytes / 64));
  const directories = new Map();
  function windowAt(file, offset) {
    const hash = files[file].hash,
      bytes = sourceBytes.get(file);
    let rows = directories.get(hash);
    if (!rows) {
      rows = [];
      directories.set(hash, rows);
    }
    let bucket = Math.floor(Math.min(offset, Math.max(0, bytes.length - 1)) / SOURCE_WINDOW);
    // The preceding window owns continuation bytes past a nominal cut.
    if (bucket && (bytes[bucket * SOURCE_WINDOW] & 0xc0) === 0x80) {
      let end = bucket * SOURCE_WINDOW;
      while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end++;
      if (offset < end || end === bytes.length) bucket--;
    }
    let window;
    while (rows.length <= bucket) {
      const previous = rows.at(-1);
      window = navigationSourceWindow(bytes, rows.length, previous?.end ?? 0, previous?.next);
      rows.push({ end: window.end, next: window.next });
    }
    const row = rows[bucket];
    if (row.lookup) {
      row.lease.touch();
      return row.lookup;
    }
    const previous = rows[bucket - 1];
    window ??= navigationSourceWindow(bytes, bucket, previous?.end ?? 0, previous?.next);
    const lookup = { end: row.end, point: createSourceWindowPositions(window) };
    const lease = residency.claim((row.end - window.start) * 8 + window.text.length * 2 + 1024, () => {
      row.lease = row.lookup = undefined;
    });
    if (lease) {
      row.lookup = lookup;
      row.lease = lease;
    }
    graph.counters.locationPositionWindowsBuilt = (graph.counters.locationPositionWindowsBuilt ?? 0) + 1;
    return lookup;
  }
  const position = (window, offset) => {
    const point = window.point(offset);
    return { character: point.column - 1, line: point.lineNumber - 1 };
  };
  // Many symbols point to the same address. Reuse their common fields:
  // relation-specific fields still come from the caller. A preview can keep
  // both bounded UTF-16 decode buffers alive, in addition to its coordinates.
  const projected = new Map();
  let remaining = Math.floor(compilerResources().memoryBytes / 32 / 2048);
  const project = (loc, record) => {
    // Plain coordinates dominate service replies. Share the entire immutable
    // display in canonical key order. Rich relations retain their extra fields.
    if (
      Object.keys(loc).length === 3 &&
      Object.hasOwn(loc, "start") &&
      Object.hasOwn(loc, "end") &&
      Object.hasOwn(loc, "file")
    )
      return record;
    return { ...loc, ...record };
  };
  return (loc) => {
    const known = projected.get(loc.file)?.get(loc.start);
    if (known && known.end === loc.end) {
      graph.counters.locationDisplayHits = (graph.counters.locationDisplayHits ?? 0) + 1;
      return project(loc, known);
    }
    const first = windowAt(loc.file, loc.start);
    // Endpoints at a window boundary still use the directory's native
    // choice of window, including UTF-8 and split CRLF adjustments.
    const last = loc.end < first.end ? first : windowAt(loc.file, loc.end);
    const start = position(first, loc.start);
    const end = position(last, loc.end);
    const { preview, highlight } = sourceLocationPreview(sourceBytes.get(loc.file), loc.start, loc.end, {
      fileStart: true,
    });
    const display = {
      end: loc.end,
      file: loc.file,
      highlight: { end: highlight.end, start: highlight.start },
      preview,
      range: { end, start },
      start: loc.start,
    };
    if (remaining > 0) {
      let index = projected.get(loc.file);
      if (!index) projected.set(loc.file, (index = new Map()));
      if (!index.has(loc.start)) remaining--;
      index.set(loc.start, display);
    }
    return project(loc, display);
  };
}
