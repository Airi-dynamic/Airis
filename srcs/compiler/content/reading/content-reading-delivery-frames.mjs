import { gunzipSync } from "node:zlib";
import { readStoredLogicalRange } from "../../logical/storage/logical-range-store.mjs";
import { logicalRangeRows } from "../../../src/shared/logical/logical-range.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";

/** Current placement of stable source leaves lives in the existing physical
 * spool. Matching a completed reading group opens no private row recipes. */
export function readingDeliveryFrames({ store, database, signal }) {
  database.exec(
    "CREATE TEMP TABLE reading_delivery_frames(ordinal INTEGER PRIMARY KEY,source TEXT NOT NULL UNIQUE,value TEXT NOT NULL)",
  );
  const put = database.prepare("INSERT INTO reading_delivery_frames VALUES(?,?,?)"),
    at = database.prepare(
      "SELECT value FROM reading_delivery_frames WHERE ordinal<=? ORDER BY ordinal DESC LIMIT 1",
    ),
    source = database.prepare("SELECT value FROM reading_delivery_frames WHERE source=?");
  let current, layoutRows, values, cursor;
  const select = (frame) => {
      if (current?.source === frame.source) return;
      current = frame;
      layoutRows = undefined;
      values = undefined;
    },
    read = (ref) => readStoredLogicalRange(store, ref, signal);
  return {
    append(frame) {
      const { ordinal, source, nativeInput, from, layout, root, reused } = frame;
      put.run(ordinal, source, JSON.stringify({ ordinal, source, nativeInput, from, layout, root, reused }));
    },
    at(ordinal) {
      if (!cursor || ordinal < cursor.ordinal || ordinal >= cursor.ordinal + cursor.layout.count)
        cursor = JSON.parse(at.get(ordinal).value);
      return cursor;
    },
    source(key) {
      if (cursor?.source === key) return cursor;
      const row = source.get(key);
      return row && JSON.parse(row.value);
    },
    matches(slices) {
      let end;
      for (const slice of slices) {
        const frame = this.source(slice.source);
        if (
          !frame ||
          frame.nativeInput !== slice.input ||
          slice.from < 0 ||
          slice.to > frame.layout.count ||
          (end !== undefined && frame.ordinal + slice.from !== end)
        )
          return false;
        end = frame.ordinal + slice.to;
      }
      return true;
    },
    async row(frame, slot) {
      select(frame);
      if (!layoutRows) {
        layoutRows = [];
        let from = frame.from;
        const page = await read(frame.layout);
        for (const [index, row] of page.rows.entries()) {
          layoutRows.push({
            value: row.value,
            extent: row.extent,
            ordinal: frame.ordinal + index,
            start: from,
          });
          from += row.extent;
        }
      }
      return layoutRows[slot];
    },
    async from(anchor) {
      const frame = this.source(anchor.source);
      return (await this.row(frame, anchor.slot)).start + anchor.offset;
    },
    async value(frame, slot) {
      select(frame);
      if (!values) {
        values = [];
        for await (const { value } of logicalRangeRows(frame.root, read, { signal }))
          values.push(
            value.body ? JSON.parse(gunzipSync(unwrapPayload(await store.get(value.body)))) : value,
          );
      }
      return values[slot];
    },
  };
}
